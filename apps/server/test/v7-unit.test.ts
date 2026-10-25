import { describe, expect, jest, test } from "bun:test";
import { authSecrets, createAuth } from "@alchemy/auth";
import { toCrashSummaryDto } from "@alchemy/db/dto";
import type { GameServerDto } from "@alchemy/shared/api";
import { crashCauseSuffix } from "@alchemy/shared/crashes";
import {
	HOST_KEY_FINGERPRINT_OUTPUT,
	HOST_KEY_MISMATCH_CODE,
} from "@alchemy/shared/fleet";
import { accessFor, OWNER_ACCESS } from "@alchemy/shared/permissions";
import { WAKER_TOKEN_STALE_HEADER } from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import mongoose from "mongoose";
import {
	formatOutput,
	keyLabel,
	nextSecretsValue,
} from "../src/cli/rotate-platform-secret";
import { parsePlatformSecrets, runtimeSecretFor } from "../src/config";
import { rateLimitKey } from "../src/lib/client-ip";
import { MAX_KEYS, TokenBucketLimiter } from "../src/lib/rate-limit";
import { generatedSecretFallback } from "../src/lib/runtime-config";
import { SecretBox, sealedKeyVersion } from "../src/lib/secret-box";
import {
	crashDetails,
	notificationForActivity,
} from "../src/notifications/notifier";
import {
	resetCounters,
	wakerAuthPrevious,
} from "../src/observability/counters";
import {
	deployResult,
	hostKeyMismatchMessage,
	isHostKeyMismatch,
	isSshNotReady,
	parseStackOutputs,
} from "../src/provisioner/drivers/alchemy";
import { classifyJobError } from "../src/provisioner/error-class";
import { BUS_IDLE_EVICT_MS, ServerBus } from "../src/realtime/bus";
import {
	CONSOLE_SCROLLBACK_MAX_BYTES,
	RingBuffer,
} from "../src/realtime/ring-buffer";
import { crashPrompt } from "../src/routes/ai";
import { fileSearchParams } from "../src/routes/files";
import { filterFrame } from "../src/routes/socket";
import { flagPreviousToken, wakerTokenMatch } from "../src/routes/waker";
import {
	crashLoopWindow,
	relativeCrashReportPath,
} from "../src/services/crash-incidents";
import {
	type MaintenanceChore,
	MaintenanceLoop,
} from "../src/services/maintenance";
import { opsEventBody, sendOpsEvent } from "../src/services/platform-watchdog";

/** v7: pure server pieces (ring buffer, keyring, waker rotation, L5, P1/P7 helpers). */

const OLD = "o".repeat(40);
/** A member without `console.read`. */
const NO_CONSOLE = accessFor("member", ["files.read"]);
const LAST_SEGMENT = /\.[^.]+$/;
const NEXT_SECRETS = /^1:[\w-]{43},0:o+$/;
const NEW = "n".repeat(40);

/** Deterministic PRNG for the property test. */
function prng(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
}

describe("v7 L14: RingBuffer", () => {
	test("matches a naive reference under random push / replace / tail", () => {
		const random = prng(7);
		for (const capacity of [1, 2, 5, 17]) {
			const ring = new RingBuffer(capacity);
			let reference: string[] = [];
			for (let step = 0; step < 2000; step += 1) {
				const roll = random();
				if (roll < 0.6) {
					const lines = Array.from(
						{ length: Math.floor(random() * (capacity * 2 + 1)) },
						(_, index) => `l${step}.${index}`
					);
					ring.push(...lines);
					reference = [...reference, ...lines].slice(-capacity);
				} else if (roll < 0.7) {
					const lines = Array.from(
						{ length: Math.floor(random() * (capacity * 3)) },
						(_, index) => `r${step}.${index}`
					);
					ring.replace(lines);
					reference = lines.slice(-capacity);
				} else {
					const count = Math.floor(random() * (capacity + 3)) - 1;
					expect(ring.tail(count)).toEqual(
						reference.slice(Math.max(0, reference.length - Math.max(0, count)))
					);
				}
				expect(ring.size).toBe(reference.length);
				expect(ring.tail()).toEqual(reference);
			}
		}
	});

	test("byte cap evicts the oldest lines, keeps the newest", () => {
		const ring = new RingBuffer(100, 10);
		ring.push("aaaa", "bbbb");
		expect(ring.bytes).toBe(8);
		ring.push("cccc");
		expect(ring.tail()).toEqual(["bbbb", "cccc"]);
		// Multi-byte characters count in UTF-8 bytes.
		ring.push("éé");
		expect(ring.tail()).toEqual(["cccc", "éé"]);
		expect(ring.bytes).toBe(8);
		// A single line over the cap is still kept (alone).
		ring.push("x".repeat(50));
		expect(ring.tail()).toEqual(["x".repeat(50)]);
		ring.clear();
		expect(ring.size).toBe(0);
		expect(ring.bytes).toBe(0);
		expect(new RingBuffer(0).tail()).toEqual([]);
		expect(CONSOLE_SCROLLBACK_MAX_BYTES).toBe(1024 * 1024);
	});
});

describe("v7 L14: bus eviction", () => {
	const stats = { cpu: 1 } as never;
	const players = { online: 1 } as never;

	test("evict keeps a watched console and working subscribers", () => {
		const bus = new ServerBus();
		const frames: string[] = [];
		const unsubscribe = bus.subscribe("s1", (message) =>
			frames.push(message.type)
		);
		bus.appendConsole("s1", ["hello"]);
		bus.setStats("s1", stats);
		bus.setPlayers("s1", players);
		bus.evict("s1");
		expect(bus.getStats("s1")).toBeNull();
		expect(bus.getPlayers("s1")).toBeNull();
		expect(bus.consoleTail("s1")).toEqual(["hello"]);
		bus.appendConsole("s1", ["again"]);
		expect(frames).toEqual(["console", "stats", "players", "console"]);
		unsubscribe();
		bus.evict("s1");
		expect(bus.consoleSize("s1")).toBe(0);
		expect(bus.cachedServerCount()).toBe(0);
	});

	test("sweepIdle drops idle unwatched servers only", () => {
		jest.useFakeTimers();
		try {
			const bus = new ServerBus();
			bus.appendConsole("idle", ["x"]);
			bus.appendConsole("watched", ["x"]);
			bus.seedConsole("busy", ["x"]);
			bus.setDisk("disk-only", {
				at: new Date().toISOString(),
				level: 95,
				type: "disk",
				usedPct: 91,
			});
			bus.subscribe("watched", () => undefined);
			const start = Date.now();
			jest.advanceTimersByTime(BUS_IDLE_EVICT_MS - 1000);
			bus.setStats("busy", stats);
			expect(bus.sweepIdle(Date.now())).toEqual(["disk-only"]);
			jest.advanceTimersByTime(1000);
			expect(bus.sweepIdle(start + BUS_IDLE_EVICT_MS)).toEqual(["idle"]);
			expect(bus.consoleSize("watched")).toBe(1);
			expect(bus.consoleSize("busy")).toBe(1);
			bus.clear("busy");
			expect(bus.cachedServerCount()).toBe(1);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("v7 L3a: SecretBox keyring", () => {
	test("v1 payloads open with any key, v2 names its key", () => {
		const legacy = new SecretBox(OLD, "test");
		const v1 = legacy.seal("hello");
		// Pre-v7 format, re-created by hand from a v2 seal of key version 0.
		expect(v1.startsWith("v2.0.")).toBe(true);
		const [, , iv, tag, ciphertext] = v1.split(".");
		const old = `v1.${iv}.${tag}.${ciphertext}`;
		const ring = new SecretBox(
			[
				{ value: NEW, version: 2 },
				{ value: OLD, version: 0 },
			],
			"test"
		);
		expect(ring.open(old)).toBe("hello");
		expect(ring.open(v1)).toBe("hello");
		const fresh = ring.seal("world");
		expect(sealedKeyVersion(fresh)).toBe(2);
		expect(ring.currentVersion).toBe(2);
		expect(ring.open(fresh)).toBe("world");
		// The old box alone cannot read values sealed after the rotation.
		expect(legacy.open(fresh)).toBeNull();
	});

	test("wrong key, wrong purpose and malformed values give null", () => {
		const sealed = new SecretBox(OLD, "test").seal("x");
		expect(new SecretBox(NEW, "test").open(sealed)).toBeNull();
		expect(new SecretBox(OLD, "other").open(sealed)).toBeNull();
		const box = new SecretBox(OLD, "test");
		for (const bad of [
			"",
			"v3.a.b.c",
			"v2.x.a.b.c",
			"v2.0.a.b",
			"v1.a.b",
			"v1.AAAA.AA.AA",
			sealed.replace(LAST_SEGMENT, ".AAAA"),
		]) {
			expect(box.open(bad)).toBeNull();
		}
		expect(() => new SecretBox("short", "test")).toThrow("16 characters");
		expect(() => new SecretBox([], "test")).toThrow("at least one");
		expect(sealedKeyVersion("v1.a.b.c")).toBeNull();
	});

	test("reseal moves values to the current key once (idempotent)", () => {
		const before = new SecretBox(OLD, "test").seal("target");
		const ring = new SecretBox(
			[
				{ value: NEW, version: 1 },
				{ value: OLD, version: 0 },
			],
			"test"
		);
		expect(ring.needsReseal(before)).toBe(true);
		const after = ring.reseal(before);
		expect(after).not.toBeNull();
		expect(ring.open(after as string)).toBe("target");
		expect(ring.needsReseal(after as string)).toBe(false);
		expect(ring.reseal(after as string)).toBeNull();
		// Unreadable values are not re-sealable.
		expect(
			ring.needsReseal(new SecretBox("z".repeat(40), "test").seal("x"))
		).toBe(false);
		expect(keyLabel(ring, before)).toBe("v0");
		expect(keyLabel(ring, after as string)).toBe("v1");
		const [, , iv, tag, ciphertext] = before.split(".");
		expect(keyLabel(ring, `v1.${iv}.${tag}.${ciphertext}`)).toBe("legacy");
		expect(keyLabel(ring, "v2.9.a.b.c")).toBe("unreadable");
		expect(keyLabel(ring, "garbage")).toBe("unreadable");
	});
});

describe("v7 L3a: platform secrets config", () => {
	test("unset = BETTER_AUTH_SECRET as version 0", () => {
		expect(parsePlatformSecrets(undefined, OLD)).toEqual([
			{ value: OLD, version: 0 },
		]);
		expect(parsePlatformSecrets("  ", OLD)).toEqual([
			{ value: OLD, version: 0 },
		]);
	});

	test("keyring order, legacy must be listed, validation", () => {
		expect(parsePlatformSecrets(`2:${NEW},1:${OLD}`, OLD)).toEqual([
			{ value: NEW, version: 2 },
			{ value: OLD, version: 1 },
		]);
		expect(parsePlatformSecrets(`1:${NEW},0:${OLD}`, OLD)).toEqual([
			{ value: NEW, version: 1 },
			{ value: OLD, version: 0 },
		]);
		// A dropped (e.g. leaked) BETTER_AUTH_SECRET is never kept implicitly.
		expect(() => parsePlatformSecrets(`1:${NEW}`, OLD)).toThrow(
			"BETTER_AUTH_SECRET must equal one BETTER_AUTH_SECRETS entry"
		);
		expect(parsePlatformSecrets(`1:${NEW}`, NEW)).toEqual([
			{ value: NEW, version: 1 },
		]);
		expect(() => parsePlatformSecrets("nope", OLD)).toThrow(
			"<version>:<secret>"
		);
		expect(() => parsePlatformSecrets("1:short", OLD)).toThrow("32 characters");
		expect(() => parsePlatformSecrets(`1:${NEW},1:${OLD}`, OLD)).toThrow(
			"twice"
		);
		expect(() => parsePlatformSecrets(`0:${NEW}`, OLD)).toThrow(
			"BETTER_AUTH_SECRET must equal"
		);
	});

	test("generated fallbacks are stable across a rotation", () => {
		const before = parsePlatformSecrets(undefined, OLD);
		const after = parsePlatformSecrets(`1:${NEW},0:${OLD}`, OLD);
		const fallback = (secret: string) =>
			generatedSecretFallback(secret, "server-1", "RCON_PASSWORD");
		expect(fallback(runtimeSecretFor(after, undefined))).toBe(
			fallback(runtimeSecretFor(before, undefined))
		);
		expect(runtimeSecretFor(after, 1)).toBe(NEW);
		expect(() => runtimeSecretFor(after, 7)).toThrow(
			"RUNTIME_SECRET_VERSION=7"
		);
		expect(() => runtimeSecretFor([], undefined)).toThrow("No platform secret");
		// Once the old version is dropped it no longer derives anything.
		const retired = parsePlatformSecrets(`1:${NEW}`, NEW);
		expect(runtimeSecretFor(retired, undefined)).toBe(NEW);
		expect(() => runtimeSecretFor(retired, 0)).toThrow(
			"RUNTIME_SECRET_VERSION=0"
		);
	});

	test("Better Auth gets `secrets` only for a real keyring", async () => {
		expect(authSecrets({ BETTER_AUTH_SECRET: OLD })).toEqual({});
		expect(
			authSecrets({
				BETTER_AUTH_SECRET: OLD,
				BETTER_AUTH_SECRETS: [{ value: OLD, version: 0 }],
			})
		).toEqual({});
		const ring = parsePlatformSecrets(`1:${NEW},0:${OLD}`, OLD);
		expect(
			authSecrets({ BETTER_AUTH_SECRET: OLD, BETTER_AUTH_SECRETS: ring })
		).toEqual({
			secrets: [
				{ value: NEW, version: 1 },
				{ value: OLD, version: 0 },
			],
		});
		// Better Auth accepts the keyring: the current key signs, both decrypt.
		const client = new mongoose.mongo.MongoClient(
			"mongodb://127.0.0.1:9/never-connected"
		);
		const auth = createAuth(
			{
				BETTER_AUTH_SECRET: OLD,
				BETTER_AUTH_SECRETS: ring,
				BETTER_AUTH_URL: "https://api.test",
				CORS_ORIGIN: "https://app.test",
				POLAR_SUCCESS_URL: "https://app.test/success",
			},
			client.db(),
			{ nodeEnv: "test" }
		);
		const context = (await auth.$context) as unknown as {
			secret: string;
			secretConfig: { currentVersion: number; keys: Map<number, string> };
		};
		expect(context.secret).toBe(NEW);
		expect(context.secretConfig.currentVersion).toBe(1);
		expect([...context.secretConfig.keys.keys()]).toEqual([1, 0]);
		await client.close();
	});

	test("a dropped secret leaves Better Auth entirely", async () => {
		const retired = [{ value: NEW, version: 1 }];
		expect(() =>
			authSecrets({ BETTER_AUTH_SECRET: OLD, BETTER_AUTH_SECRETS: retired })
		).toThrow("BETTER_AUTH_SECRET must equal one BETTER_AUTH_SECRETS entry");
		const client = new mongoose.mongo.MongoClient(
			"mongodb://127.0.0.1:9/never-connected"
		);
		const auth = createAuth(
			{
				BETTER_AUTH_SECRET: NEW,
				BETTER_AUTH_SECRETS: retired,
				BETTER_AUTH_URL: "https://api.test",
				CORS_ORIGIN: "https://app.test",
				POLAR_SUCCESS_URL: "https://app.test/success",
			},
			client.db(),
			{ nodeEnv: "test" }
		);
		const context = (await auth.$context) as unknown as {
			options: unknown;
			secret: string;
			secretConfig: unknown;
		};
		expect(context.secret).toBe(NEW);
		const keyMaterial = JSON.stringify(context.secretConfig, (_key, value) =>
			value instanceof Map ? [...value.entries()] : value
		);
		expect(keyMaterial).not.toContain(OLD);
		await client.close();
	});

	test("rotation CLI: --dry-run / --reseal never print secrets", () => {
		const ring = [
			{ value: "s1-current-secret", version: 1 },
			{ value: "s0-legacy-secret", version: 0 },
		];
		const report = { byKey: { v0: 2, v1: 3 }, channels: 4, resealed: 2 };
		for (const flags of [
			{ dryRun: true, reseal: false },
			{ dryRun: false, reseal: true },
		]) {
			const text = formatOutput(ring, flags, report).join("\n");
			expect(text).toContain("versions (current first): 1, 0");
			expect(text).toContain("v0: 2");
			expect(text).not.toContain("s0-legacy-secret");
			expect(text).not.toContain("s1-current-secret");
			expect(text).not.toContain("BETTER_AUTH_SECRETS=");
		}
		const printed = formatOutput(
			ring,
			{ dryRun: false, reseal: false },
			undefined,
			"fresh"
		).join("\n");
		expect(printed).toContain(
			"BETTER_AUTH_SECRETS=2:fresh,1:s1-current-secret,0:s0-legacy-secret"
		);
		expect(printed).toContain("do not paste it into logs");
		expect(printed).toContain("also set BETTER_AUTH_SECRET to the new secret");
	});

	test("rotation CLI: next BETTER_AUTH_SECRETS value", () => {
		expect(
			nextSecretsValue(
				[
					{ value: NEW, version: 2 },
					{ value: OLD, version: 0 },
				],
				"fresh"
			)
		).toBe(`3:fresh,2:${NEW},0:${OLD}`);
		const generated = nextSecretsValue([{ value: OLD, version: 0 }]);
		expect(generated).toMatch(NEXT_SECRETS);
	});
});

describe("v7 L3b: waker token rotation", () => {
	const at = (master: string) => wakerNodeToken(master, "fsn1", "4242");

	test("current, previous, third token", () => {
		expect(wakerTokenMatch(at(NEW), NEW, OLD, "fsn1", "4242")).toBe("current");
		expect(wakerTokenMatch(at(OLD), NEW, OLD, "fsn1", "4242")).toBe("previous");
		expect(wakerTokenMatch(at(OLD), NEW, null, "fsn1", "4242")).toBeNull();
		expect(
			wakerTokenMatch(at("t".repeat(40)), NEW, OLD, "fsn1", "4242")
		).toBeNull();
		expect(wakerTokenMatch(undefined, NEW, OLD, "fsn1", "4242")).toBeNull();
	});

	test("previous match sets the stale header and counts", () => {
		resetCounters();
		const headers: Record<string, string> = {};
		flagPreviousToken("current", "fsn1", (name, value) => {
			headers[name] = value;
		});
		expect(headers).toEqual({});
		flagPreviousToken("previous", "fsn1", (name, value) => {
			headers[name] = value;
		});
		expect(headers).toEqual({ [WAKER_TOKEN_STALE_HEADER]: "1" });
		expect(wakerAuthPrevious.samples()).toEqual([
			{ labels: { location: "fsn1" }, value: 1 },
		]);
		resetCounters();
	});
});

describe("v7 L5: host key outputs and mismatch", () => {
	const fingerprint = `SHA256:${"Ab+/".repeat(10)}xyz`;

	test("hostKeyFingerprint output with + / :", () => {
		const outputs = parseStackOutputs(
			`ipv4: 203.0.113.5\n${HOST_KEY_FINGERPRINT_OUTPUT}: "${fingerprint}"\nhostname: "mc.example"`
		);
		expect(outputs.hostKeyFingerprint).toBe(fingerprint);
		expect(outputs.ipv4).toBe("203.0.113.5");
		expect(
			parseStackOutputs(`${HOST_KEY_FINGERPRINT_OUTPUT}: SHA256:short`)
				.hostKeyFingerprint
		).toBeUndefined();
		expect(
			parseStackOutputs(`${HOST_KEY_FINGERPRINT_OUTPUT}: null`)
				.hostKeyFingerprint
		).toBeUndefined();
		const result = deployResult(
			{
				action: "deploy",
				scope: null,
				server: { hetzner: {} } as never,
			} as never,
			{ hostKeyFingerprint: fingerprint, serverId: "77" },
			null
		);
		expect(result.hetzner?.hostKeyFingerprint).toBe(fingerprint);
	});

	test("a mismatch is never SSH-not-ready, and is classified internal", () => {
		const raw =
			"ssh exited with code 255\nHost key verification failed.\nother";
		expect(isHostKeyMismatch(raw)).toBe(true);
		expect(isSshNotReady(raw)).toBe(false);
		expect(isSshNotReady("ssh exited with code 255: Connection refused")).toBe(
			true
		);
		expect(hostKeyMismatchMessage(raw)).toBe(
			`${HOST_KEY_MISMATCH_CODE}: Host key verification failed.`
		);
		const patched = `error: ${HOST_KEY_MISMATCH_CODE}: Host key verification failed. (ssh -p 22 root@1.2.3.4)`;
		expect(
			hostKeyMismatchMessage(`x\n${HOST_KEY_MISMATCH_CODE}: line one`)
		).toBe(`${HOST_KEY_MISMATCH_CODE}: line one`);
		expect(hostKeyMismatchMessage(patched)).toStartWith(
			`${HOST_KEY_MISMATCH_CODE}: `
		);
		expect(
			classifyJobError(`${HOST_KEY_MISMATCH_CODE}: hetzner 500 network`)
		).toBe("internal");
	});

	test("ops event bodies", () => {
		const event = { key: "k", message: "m", title: "t" };
		expect(
			opsEventBody("https://hooks.slack.com/services/a/b/c", event)
		).toHaveProperty("blocks");
		expect(
			opsEventBody("https://discord.com/api/webhooks/1/x", event)
		).toHaveProperty("embeds");
		expect(opsEventBody("https://example.com/hook", event)).toEqual({
			key: "k",
			text: "[Alchemy ALERT] t: m",
		});
	});

	test("sendOpsEvent mails and posts, never throws", async () => {
		const mails: string[] = [];
		const posts: string[] = [];
		await sendOpsEvent(
			{
				config: { opsAlertWebhookUrl: "https://example.com/hook" },
				emailOperators: (subject) => {
					mails.push(subject);
					return Promise.reject(new Error("smtp down"));
				},
				fetch: ((url: string) => {
					posts.push(url);
					return Promise.resolve(new Response("no", { status: 500 }));
				}) as unknown as typeof fetch,
			},
			{ key: "k", message: "m", title: "Host key" }
		);
		expect(mails).toEqual(["[Alchemy ALERT] Host key"]);
		expect(posts).toEqual(["https://example.com/hook"]);
		await sendOpsEvent(
			{
				config: { opsAlertWebhookUrl: null },
				emailOperators: () => Promise.resolve(),
			},
			{ key: "k", message: "m", title: "t" }
		);
	});
});

describe("v7 P1/P7 helpers", () => {
	test("crash notification text and data", () => {
		const entry = {
			createdAt: new Date(),
			message: "Game crashed: exit 137",
			metadata: { incidentId: "abc", signatures: ["out-of-memory", 4, "nope"] },
			serverId: "s",
			type: "power.crashed",
		};
		const notification = notificationForActivity(entry);
		expect(notification?.message).toBe(
			`Game crashed: exit 137${crashCauseSuffix(["out-of-memory"])}`
		);
		expect(notification?.message).toContain("likely cause: Out of memory");
		expect(notification?.data).toEqual({
			incidentId: "abc",
			signatures: ["out-of-memory", "nope"],
		});
		expect(crashDetails({})).toEqual({ data: {}, suffix: "" });
	});

	test("crash summary, prompt and report paths", () => {
		const lastCrash = {
			at: new Date("2026-10-25T10:00:00Z"),
			id: "inc1",
			lastAt: new Date("2026-10-25T10:05:00Z"),
			signatureIds: ["port-in-use", "out-of-memory"],
			state: "crash_loop" as const,
		};
		expect(toCrashSummaryDto(lastCrash)).toEqual({
			action: "ports",
			at: "2026-10-25T10:00:00.000Z",
			id: "inc1",
			lastAt: "2026-10-25T10:05:00.000Z",
			state: "crash_loop",
			titles: ["Port already in use", "Out of memory"],
		});
		expect(
			toCrashSummaryDto({ ...lastCrash, signatureIds: [] }).action
		).toBeUndefined();
		const now = lastCrash.lastAt.getTime() + 60_000;
		const prompt = crashPrompt({ lastCrash } as never, OWNER_ACCESS, now);
		expect(prompt).toContain("crash incident inc1");
		expect(prompt).toContain("in a crash loop");
		expect(crashPrompt({ lastCrash } as never, NO_CONSOLE, now)).toBe("");
		expect(
			crashPrompt({ lastCrash } as never, OWNER_ACCESS, now + 7 * 3_600_000)
		).toBe("");
		expect(crashPrompt({ lastCrash: null } as never, OWNER_ACCESS, now)).toBe(
			""
		);
		expect(relativeCrashReportPath("./crash-reports/c.txt", "/data")).toBe(
			"crash-reports/c.txt"
		);
		expect(relativeCrashReportPath("/data/crash-reports/c.txt", "/data/")).toBe(
			"crash-reports/c.txt"
		);
		expect(relativeCrashReportPath("/elsewhere/c.txt", "/data")).toBe(
			"/elsewhere/c.txt"
		);
		expect(relativeCrashReportPath("c.txt", undefined)).toBe("c.txt");
	});

	test("lastCrash is stripped from socket frames without console.read", () => {
		const server = {
			access: OWNER_ACCESS,
			lastCrash: toCrashSummaryDto({
				at: new Date(),
				id: "i",
				lastAt: new Date(),
				signatureIds: [],
				state: "crashed",
			}),
		} as unknown as GameServerDto;
		const member = filterFrame({ server, type: "server" }, NO_CONSOLE);
		expect(
			member && "server" in member && member.server.lastCrash
		).toBeUndefined();
		const owner = filterFrame({ server, type: "server" }, OWNER_ACCESS);
		expect(owner && "server" in owner && owner.server.lastCrash?.id).toBe("i");
	});

	test("file search query -> RPC params", () => {
		expect(fileSearchParams({ limit: 10, name: "*.yml", root: "/" })).toEqual({
			caseSensitive: false,
			maxResults: 10,
			name: "*.yml",
			root: "/",
		});
		expect(
			fileSearchParams({
				caseSensitive: true,
				content: "motd",
				limit: 5,
				root: "config",
			})
		).toEqual({
			caseSensitive: true,
			content: "motd",
			maxResults: 5,
			root: "config",
		});
	});
});

describe("v7 M12: TokenBucketLimiter.prune", () => {
	test("refilled buckets go first; a full map of busy keys is cleared", () => {
		let now = 0;
		const limiter = new TokenBucketLimiter({
			capacity: 2,
			now: () => now,
			refillPerSecond: 1,
		});
		// Half the keys drained at t=0 (refilled by t=10 s), half at t=10 s.
		for (let index = 0; index < MAX_KEYS / 2; index += 1) {
			limiter.take(`old-${index}`, 2);
		}
		now = 10_000;
		for (let index = 0; index < MAX_KEYS / 2; index += 1) {
			limiter.take(`busy-${index}`, 2);
		}
		expect(limiter.size).toBe(MAX_KEYS);
		limiter.take("new");
		// Every refilled (old) bucket was dropped; the busy ones stay.
		expect(limiter.size).toBe(MAX_KEYS / 2 + 1);
		expect(limiter.peek("busy-0")).toBe(1);
		expect(limiter.peek("old-0")).toBe(0);
		// Fill with busy keys only: today's behaviour clears everything.
		for (let index = 0; limiter.size < MAX_KEYS; index += 1) {
			limiter.take(`more-${index}`, 2);
		}
		limiter.take("overflow", 2);
		expect(limiter.size).toBe(1);
		expect(limiter.peek("busy-0")).toBe(0);
	});
});

describe("v7 M12: MaintenanceLoop", () => {
	test("a failing chore does not stop the others; ticks never overlap", async () => {
		const ran: string[] = [];
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chores: MaintenanceChore[] = [
			[
				"first",
				async () => {
					ran.push("first");
					await gate;
				},
			],
			[
				"broken",
				() => {
					ran.push("broken");
					return Promise.reject(new Error("boom"));
				},
			],
			[
				"last",
				() => {
					ran.push("last");
					return Promise.resolve();
				},
			],
		];
		const loop = new MaintenanceLoop({} as never, chores);
		expect(loop.lastTickAt).toBeNull();
		const first = loop.tick();
		// Overlapping tick: returns at once, runs nothing.
		await loop.tick();
		expect(ran).toEqual(["first"]);
		release();
		await first;
		expect(ran).toEqual(["first", "broken", "last"]);
		expect(loop.lastTickAt).toBeInstanceOf(Date);
		expect(loop.intervalMs).toBe(10 * 60_000);
	});
});

describe("v7 review: per-IP rate-limit keys", () => {
	test("IPv6 clients share their /64", () => {
		const key = rateLimitKey("2001:db8:1:2::1");
		expect(rateLimitKey("2001:db8:1:2:ffff::9")).toBe(key);
		expect(rateLimitKey("2001:DB8:1:2:0:0:0:abcd")).toBe(key);
		expect(rateLimitKey("2001:db8:1:3::1")).not.toBe(key);
		expect(rateLimitKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
		expect(rateLimitKey("1.2.3.4")).toBe("1.2.3.4");
		expect(rateLimitKey("")).toBe("unknown");
	});

	test("a /64 gets one bucket", () => {
		const limiter = new TokenBucketLimiter({
			capacity: 1,
			refillPerSecond: 1 / 60,
		});
		expect(limiter.take(rateLimitKey("2001:db8:1:2::1"))).toBe(0);
		expect(limiter.take(rateLimitKey("2001:db8:1:2::2"))).toBeGreaterThan(0);
		expect(limiter.take(rateLimitKey("2001:db8:1:3::1"))).toBe(0);
	});
});

describe("v7 review: crash-loop window", () => {
	const minute = 60_000;
	const at = (minutes: number) =>
		new Date(Date.UTC(2026, 9, 1) + minutes * minute);

	test("only crashes inside one 10-minute window count", () => {
		expect(crashLoopWindow([at(0), at(1), at(2)], at(3))).toHaveLength(4);
		expect(crashLoopWindow([at(0), at(9), at(18)], at(27))).toEqual([
			at(18),
			at(27),
		]);
		expect(
			crashLoopWindow([at(0), at(1), at(2), at(3)], at(4)).map((d) =>
				d.getTime()
			)
		).toEqual([at(1), at(2), at(3), at(4)].map((d) => d.getTime()));
		expect(crashLoopWindow([at(0).toISOString()], at(10))).toEqual([at(10)]);
	});
});
