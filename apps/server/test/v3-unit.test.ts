import { describe, expect, jest, test } from "bun:test";
import { createAuth, DEV_NATIVE_ORIGINS, trustedOrigins } from "@alchemy/auth";
import type { Database } from "@alchemy/db";
import { jobLogTail } from "@alchemy/db/dto";
import { JOB_LOG_MAX_BYTES } from "@alchemy/db/models/provision-job.model";
import { fillGeneratedSecrets, validateVariables } from "@alchemy/db/variables";
import type { ServerSocketMessage } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import {
	type NotificationPayload,
	SIGNATURE_HEADER,
	verifyWebhookSignature,
} from "@alchemy/shared/notifications";
import { accessFor, OWNER_ACCESS } from "@alchemy/shared/permissions";
import {
	AGENT_MAX_PAYLOAD_BYTES,
	AGENT_MAX_RPC_RESULT_BYTES,
	type GameRuntimeConfig,
} from "@alchemy/shared/protocol";

import { allowedNativeProtocols } from "../src/app";
import {
	hourSlices,
	MAX_METERED_MINUTES,
	meterAdvance,
} from "../src/billing/usage";
import { ipMatches, ipv6Prefix64, normalizeIp } from "../src/lib/client-ip";
import { assertPublicUrl, isPrivateAddress } from "../src/lib/public-host";
import { TokenBucketLimiter } from "../src/lib/rate-limit";
import {
	buildRuntimeConfig,
	generatedSecretFallback,
	WeakSecretError,
} from "../src/lib/runtime-config";
import { SecretBox } from "../src/lib/secret-box";
import { DeliveryError, deliver } from "../src/notifications/deliver";
import {
	CRASH_LOOP_CRASHES,
	CrashLoopDetector,
	notificationBackoffMs,
	notificationForActivity,
} from "../src/notifications/notifier";
import { buildPayload, discordBody } from "../src/notifications/render";
import { classifyJobError } from "../src/provisioner/error-class";
import { JobLog, REDACTED, Redactor } from "../src/provisioner/job-log";
import { isLoopStale } from "../src/routes/health";
import { filterFrame } from "../src/routes/socket";
import { creatorMayRun } from "../src/services/schedule-access";
import { needsFreshSession } from "../src/services/session";
import {
	type AgentSocket,
	CLOSE_PROTOCOL,
	MAX_DROPPED_FRAMES,
	MAX_PENDING_EVENT_BYTES,
	TunnelHub,
} from "../src/tunnel/hub";
import { ipBindingDecision } from "../src/tunnel/route";

const SECRET = "s".repeat(32);
const GENERATED_SECRET = /^[\w-]{32}$/;
const SERVER_ID = "507f1f77bcf86cd799439011";

describe("H7 job log redaction and ring", () => {
	const token = "agt_abcdefghijklmnopqrstuvwxyz012345";
	const databaseUrl = "mongodb://admin:hunter2-secret@db.internal:27017/app";

	test("secrets never reach persist or publish, in any encoding", async () => {
		const persisted: string[] = [];
		const published: string[] = [];
		const log = new JobLog(
			{
				persist: (text, tail) => {
					persisted.push(text, tail);
					return Promise.resolve();
				},
				publish: (append) => published.push(append),
			},
			{ secrets: [token, databaseUrl] }
		);
		log.line(`env GS_AGENT_TOKEN=${token}`);
		log.line(`url-encoded ${encodeURIComponent(token)}`);
		log.line(`base64 ${Buffer.from(token).toString("base64")}`);
		log.line(`connecting to ${databaseUrl}`);
		log.line("password hunter2-secret leaked");
		await log.flush();
		const everything = [...persisted, ...published, log.text].join("\n");
		expect(everything).not.toContain(token);
		expect(everything).not.toContain(Buffer.from(token).toString("base64"));
		expect(everything).not.toContain("hunter2-secret");
		expect(everything).toContain(REDACTED);
		expect(log.redact(`error: ${token}`)).toBe(`error: ${REDACTED}`);
	});

	test("short or empty secrets are ignored (no over-redaction)", () => {
		const redactor = new Redactor(["", null, "abc"]);
		expect(redactor.redact("abc def")).toBe("abc def");
	});

	test("keeps the newest JOB_LOG_MAX_BYTES and a line-aligned tail", async () => {
		let stored = "";
		let tail = "";
		const log = new JobLog(
			{
				persist: (text, t) => {
					stored = text;
					tail = t;
					return Promise.resolve();
				},
				publish: () => undefined,
			},
			{}
		);
		const line = "x".repeat(1000);
		for (let i = 0; i < 400; i += 1) {
			log.line(`${i} ${line}`);
		}
		await log.flush();
		expect(stored.length).toBeLessThanOrEqual(JOB_LOG_MAX_BYTES + 64);
		expect(stored.startsWith("[… earlier output truncated …]")).toBe(true);
		expect(stored).toContain(`399 ${line}`);
		expect(stored).not.toContain(`\n0 ${line}`);
		expect(tail.length).toBeLessThanOrEqual(4096);
		expect(tail).toBe(jobLogTail(stored));
	});

	test("persists at most every persistIntervalMs, publishes sooner", async () => {
		// v7 M9: fake timers instead of 260 ms of real sleeps.
		jest.useFakeTimers();
		try {
			await jobLogTimings();
		} finally {
			jest.useRealTimers();
		}
	});

	async function jobLogTimings(): Promise<void> {
		let persists = 0;
		const appended: string[] = [];
		const log = new JobLog(
			{
				persist: () => {
					persists += 1;
					return Promise.resolve();
				},
				publish: (append) => appended.push(append),
			},
			{ persistIntervalMs: 200, publishIntervalMs: 10 }
		);
		for (let i = 0; i < 50; i += 1) {
			log.line(`line ${i}`);
		}
		expect(appended).toEqual([]);
		jest.advanceTimersByTime(40);
		await Promise.resolve();
		expect(persists).toBe(0);
		expect(appended.join("")).toContain("line 49");
		jest.advanceTimersByTime(150);
		await Promise.resolve();
		expect(persists).toBe(0);
		jest.advanceTimersByTime(20);
		await Promise.resolve();
		expect(persists).toBe(1);
		await log.flush();
		// Nothing new since the timed persist: no extra write.
		expect(persists).toBe(1);
	}

	test("classifies failures for members without the log", () => {
		expect(classifyJobError("hcloud: 429 rate limit exceeded")).toBe(
			"provider_rate_limited"
		);
		expect(
			classifyJobError("resource_unavailable: server type cpx31 unavailable")
		).toBe("provider_capacity");
		expect(classifyJobError("alchemy deploy timed out after 30 min")).toBe(
			"timeout"
		);
		expect(classifyJobError("deploy was aborted")).toBe("canceled");
		expect(classifyJobError("Hetzner API error (500)")).toBe("provider_error");
		expect(classifyJobError("Cannot read properties of undefined")).toBe(
			"internal"
		);
	});

	test("job frames carry log lines only to settings holders", () => {
		const frame: ServerSocketMessage = {
			jobId: "j1",
			logAppend: "secret output\n",
			status: "running",
			type: "job",
		};
		expect(filterFrame(frame, OWNER_ACCESS)).toEqual(frame);
		expect(filterFrame(frame, accessFor("member", ["settings"]))).toEqual(
			frame
		);
		expect(filterFrame(frame, accessFor("member", ["power"]))).toEqual({
			...frame,
			logAppend: "",
		});
	});
});

describe("H1 generated RCON passwords", () => {
	const { cs2 } = GAMES;
	const server = {
		_id: { toString: () => SERVER_ID },
		desiredState: "running" as const,
		gameId: "cs2" as const,
		localPort: null,
		planId: "blaze" as const,
	};

	test("create fills generated secrets, keeps chosen ones", () => {
		const { generated, variables } = fillGeneratedSecrets(cs2, {
			CS2_SERVERNAME: "x",
		});
		expect(generated).toEqual(["CS2_RCONPW"]);
		expect(variables.CS2_RCONPW).toMatch(GENERATED_SECRET);
		const kept = fillGeneratedSecrets(cs2, { CS2_RCONPW: "my-strong-pass" });
		expect(kept.generated).toEqual([]);
		expect(kept.variables.CS2_RCONPW).toBe("my-strong-pass");
		// "changeme" counts as unset.
		expect(
			fillGeneratedSecrets(cs2, { CS2_RCONPW: "changeme" }).generated
		).toEqual(["CS2_RCONPW"]);
	});

	test("weak passwords are rejected as input", () => {
		expect(validateVariables(cs2, { CS2_RCONPW: "ChangeMe" })).toEqual([
			{
				key: "CS2_RCONPW",
				message: "This password is too easy to guess; choose another one",
			},
		]);
		expect(validateVariables(cs2, { CS2_RCONPW: "" })).toEqual([]);
	});

	test("runtime config: HMAC fallback for an empty generated secret", () => {
		const config = buildRuntimeConfig(
			{ ...server, variables: new Map() },
			{ secret: SECRET }
		);
		expect(config.env.CS2_RCONPW).toBe(
			generatedSecretFallback(SECRET, SERVER_ID, "CS2_RCONPW")
		);
		expect(config.env.CS2_RCONPW).toHaveLength(32);
		const tf2 = buildRuntimeConfig(
			{ ...server, gameId: "tf2", planId: "ember", variables: new Map() },
			{ secret: SECRET }
		);
		// The join password is always passed (empty = no password).
		expect(tf2.env.SRCDS_PW).toBe("");
		expect(tf2.env.SRCDS_RCONPW).toHaveLength(32);
	});

	test("runtime config refuses weak secrets on public RCON", () => {
		expect(() =>
			buildRuntimeConfig(
				{ ...server, variables: new Map([["CS2_RCONPW", "changeme"]]) },
				{ secret: SECRET }
			)
		).toThrow(WeakSecretError);
		expect(() =>
			buildRuntimeConfig({ ...server, variables: new Map() })
		).toThrow(WeakSecretError);
		// The local driver's simulated game has no RCON.
		expect(() =>
			buildRuntimeConfig({
				...server,
				localPort: 41_000,
				variables: new Map(),
			})
		).not.toThrow();
	});
});

describe("H6 schedule creator permissions", () => {
	const steps = [{ command: "op attacker", type: "command" as const }];
	test("creator must hold every step permission", () => {
		expect(creatorMayRun(OWNER_ACCESS, steps)).toBe(true);
		expect(creatorMayRun(accessFor("member", ["console.write"]), steps)).toBe(
			true
		);
		expect(creatorMayRun(accessFor("member", ["schedules"]), steps)).toBe(
			false
		);
		expect(creatorMayRun(null, [{ seconds: 1, type: "wait" }])).toBe(false);
	});
});

class FakeSocket implements AgentSocket {
	sent: Record<string, unknown>[] = [];
	closed: { code?: number; reason?: string } | null = null;
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close(code?: number, reason?: string) {
		this.closed = { code, reason };
	}
}

const CONFIG = {
	autoStart: true,
	container: { capAdd: ["CHOWN"], pidsLimit: 2048 },
	cpuLimit: 2,
	dataMountPath: "/data",
	env: {},
	fileOwner: "1000:1000",
	gameId: "minecraft-java",
	image: "itzg/minecraft-server:latest",
	memoryLimitMb: 1024,
	ports: [{ port: 25_565, protocol: "tcp", public: true }],
	query: "minecraft",
	startedPattern: "Done",
	stopCommand: "stop",
} satisfies GameRuntimeConfig;

const hello = (serverId: string) =>
	JSON.stringify({
		agentVersion: "3.0.0",
		features: ["disk-events"],
		hostname: "vm",
		protocolVersion: 1,
		publicIpv4: "1.2.3.4",
		publicIpv6: null,
		serverId,
		state: "running",
		type: "hello",
	});

function makeHub() {
	const violations: string[] = [];
	const events: string[] = [];
	const hub = new TunnelHub({
		onDisconnect: () => undefined,
		onEvent: (_id, event) => {
			events.push(event.event);
		},
		onHello: () => Promise.resolve(CONFIG),
		onViolation: (id, reason) => {
			violations.push(`${id}:${reason}`);
		},
	});
	return { events, hub, violations };
}

const consoleEvent = (line: string) =>
	JSON.stringify({
		payload: { event: "console", lines: [line] },
		ts: Date.now(),
		type: "event",
	});

describe("H10 tunnel bounds", () => {
	test("a flood is dropped, then the tunnel closes with CLOSE_PROTOCOL", async () => {
		const { events, hub, violations } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s1"));
		// Past the reconnect flush allowance.
		conn.flush.until = Date.now() - 1;
		const frames = 100 + MAX_DROPPED_FRAMES + 10;
		for (let i = 0; i < frames; i += 1) {
			await hub.handleMessage(conn, consoleEvent(`line ${i}`));
		}
		await conn.eventChain;
		// Burst of 2 s worth (100 frames, minus the hello) got through.
		expect(events.length).toBeLessThanOrEqual(100);
		expect(socket.closed?.code).toBe(CLOSE_PROTOCOL);
		expect(violations).toHaveLength(1);
		expect(hub.isConnected("s1")).toBe(false);
	});

	test("the offline-buffer flush after a reconnect is not a flood", async () => {
		const { events, hub, violations } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s1"));
		for (let i = 0; i < 1000; i += 1) {
			await hub.handleMessage(conn, consoleEvent(`buffered ${i}`));
		}
		await conn.eventChain;
		expect(events).toHaveLength(1000);
		expect(violations).toHaveLength(0);
		expect(socket.closed).toBeNull();
	});

	test("an oversized rpc_result fails only its call", async () => {
		const { hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s1"));
		const call = hub.call("s1", "fs.readText", { path: "big.txt" });
		const rpc = socket.sent.find((m) => m.type === "rpc") as { id: string };
		const huge = "a".repeat(AGENT_MAX_RPC_RESULT_BYTES + 10);
		await hub.handleMessage(
			conn,
			JSON.stringify({
				id: rpc.id,
				ok: true,
				result: { content: huge },
				type: "rpc_result",
			})
		);
		await expect(call).rejects.toMatchObject({ code: "too_large" });
		expect(socket.closed).toBeNull();
		expect(hub.isConnected("s1")).toBe(true);
	});

	test("results between the frame and result limits are accepted", async () => {
		const { hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s1"));
		const call = hub.call("s1", "fs.readText", { path: "big.txt" });
		const rpc = socket.sent.find((m) => m.type === "rpc") as { id: string };
		const content = "b".repeat(AGENT_MAX_PAYLOAD_BYTES + 1000);
		await hub.handleMessage(
			conn,
			JSON.stringify({
				id: rpc.id,
				ok: true,
				result: { content, size: content.length },
				type: "rpc_result",
			})
		);
		expect((await call).content).toHaveLength(content.length);
	});

	test("oversized non-result frames are dropped and counted", async () => {
		const { events, hub, violations } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s1"));
		const big = consoleEvent("c".repeat(AGENT_MAX_PAYLOAD_BYTES + 10));
		await hub.handleMessage(conn, big);
		expect(events).toHaveLength(0);
		expect(socket.closed).toBeNull();
		await hub.handleMessage(conn, big);
		await hub.handleMessage(conn, big);
		expect(socket.closed?.code).toBe(CLOSE_PROTOCOL);
		expect(violations).toHaveLength(1);
	});

	test("events buffered before welcome are capped by bytes", async () => {
		const { hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		const frame = consoleEvent("d".repeat(1000));
		for (let i = 0; i < 90; i += 1) {
			await hub.handleMessage(conn, frame);
		}
		expect(conn.pendingBytes).toBeLessThanOrEqual(MAX_PENDING_EVENT_BYTES);
		expect(conn.pendingEvents.length).toBe(90);
	});

	test("IP binding decisions", () => {
		const auth = {
			knownIps: ["5.6.7.8", "5.6.7.8", "203.0.113.10", "2a01:4f8:1:2::1"],
			serverId: SERVER_ID,
			usedNextToken: false,
		};
		const decide = (remoteIp: string, healthyTunnel = false, next = false) =>
			ipBindingDecision({
				auth: { ...auth, usedNextToken: next },
				healthyTunnel,
				remoteIp,
			});
		expect(decide("5.6.7.8", true)).toBe("accept");
		expect(decide("203.0.113.10")).toBe("accept");
		expect(decide("2a01:4f8:1:2:abcd::5", true)).toBe("accept");
		expect(decide("9.9.9.9", true)).toBe("reject");
		expect(decide("9.9.9.9")).toBe("reject");
		// A freshly deployed VM (rotated token) may come from a new address...
		expect(decide("9.9.9.9", false, true)).toBe("accept");
		// ...but never replaces a healthy tunnel.
		expect(decide("9.9.9.9", true, true)).toBe("reject");
		// Never-recorded servers (pre-v3) are bound on first connect.
		expect(
			ipBindingDecision({
				auth: { ...auth, knownIps: [null, null, "203.0.113.10", null] },
				healthyTunnel: false,
				remoteIp: "9.9.9.9",
			})
		).toBe("accept");
		expect(decide("")).toBe("accept");
	});

	test("address helpers", () => {
		expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
		expect(ipv6Prefix64("2a01:4f8:c0c:1234::1")).toBe("2a01:4f8:c0c:1234");
		expect(ipv6Prefix64("::1")).toBe("0:0:0:0");
		expect(ipv6Prefix64("1.2.3.4")).toBeNull();
		expect(
			ipMatches("2a01:4f8:c0c:1234:ffff::9", ["2a01:4f8:c0c:1234::1"])
		).toBe(true);
		expect(ipMatches("2a01:4f8:c0c:9999::1", ["2a01:4f8:c0c:1234::1"])).toBe(
			false
		);
	});

	test("auth failure limiter: peek does not consume", () => {
		let now = 0;
		const limiter = new TokenBucketLimiter({
			capacity: 10,
			now: () => now,
			refillPerSecond: 10 / 60,
		});
		expect(limiter.peek("ip")).toBe(0);
		for (let i = 0; i < 10; i += 1) {
			limiter.take("ip");
		}
		expect(limiter.peek("ip")).toBeGreaterThan(0);
		expect(limiter.peek("ip")).toBe(limiter.peek("ip"));
		now += 6000;
		expect(limiter.peek("ip")).toBe(0);
	});
});

describe("H11 metering math", () => {
	test("whole minutes, remainder carried, long gaps capped", () => {
		const from = new Date("2026-10-23T10:00:00Z");
		expect(meterAdvance(from, new Date("2026-10-23T10:00:59Z"))).toBeNull();
		const advance = meterAdvance(from, new Date("2026-10-23T10:05:30Z"));
		expect(advance?.minutes).toBe(5);
		expect(advance?.to.toISOString()).toBe("2026-10-23T10:05:00.000Z");
		const capped = meterAdvance(from, new Date("2026-12-23T10:00:00Z"));
		expect(capped?.minutes).toBe(MAX_METERED_MINUTES);
	});

	test("minutes split across hour buckets", () => {
		const slices = hourSlices(new Date("2026-10-23T10:50:00Z"), 75);
		expect(slices.map((s) => [s.periodStart.toISOString(), s.minutes])).toEqual(
			[
				["2026-10-23T10:00:00.000Z", 10],
				["2026-10-23T11:00:00.000Z", 60],
				["2026-10-23T12:00:00.000Z", 5],
			]
		);
	});
});

describe("H12 / H14 helpers", () => {
	test("loops are stale after 3 intervals", () => {
		const started = new Date("2026-10-23T10:00:00Z");
		const now = new Date("2026-10-23T10:00:10Z");
		expect(isLoopStale(undefined, started, now)).toBe(false);
		expect(
			isLoopStale({ intervalMs: 2000, lastTickAt: null }, started, now)
		).toBe(true);
		expect(
			isLoopStale(
				{ intervalMs: 2000, lastTickAt: new Date("2026-10-23T10:00:08Z") },
				started,
				now
			)
		).toBe(false);
		expect(
			isLoopStale({ intervalMs: 300_000, lastTickAt: null }, started, now)
		).toBe(false);
	});

	test("billing, delete and member routes skip the session cookie cache", () => {
		expect(needsFreshSession("DELETE", `/api/servers/${SERVER_ID}`)).toBe(true);
		expect(needsFreshSession("POST", `/api/servers/${SERVER_ID}/plan`)).toBe(
			true
		);
		expect(
			needsFreshSession("POST", `/api/servers/${SERVER_ID}/checkout`)
		).toBe(true);
		expect(needsFreshSession("GET", `/api/servers/${SERVER_ID}/members`)).toBe(
			true
		);
		expect(
			needsFreshSession("PATCH", `/api/servers/${SERVER_ID}/members/abc`)
		).toBe(true);
		expect(needsFreshSession("GET", `/api/servers/${SERVER_ID}`)).toBe(false);
		expect(needsFreshSession("POST", `/api/servers/${SERVER_ID}/power`)).toBe(
			false
		);
	});

	test("trusted origins: dev origins only outside production", () => {
		const env = { CORS_ORIGIN: "https://app.example.com" };
		const prod = trustedOrigins(env, { nodeEnv: "production" });
		expect(prod).toEqual(["https://app.example.com", "alchemy://"]);
		const dev = trustedOrigins(env, {
			nativeOrigins: ["myapp://"],
			nodeEnv: "development",
		});
		expect(dev).toEqual([
			"https://app.example.com",
			"myapp://",
			...DEV_NATIVE_ORIGINS,
		]);
	});

	test("production refuses to boot without email verification", () => {
		expect(() =>
			createAuth(
				{
					BETTER_AUTH_SECRET: SECRET,
					BETTER_AUTH_URL: "https://api.example.com",
					CORS_ORIGIN: "https://app.example.com",
					POLAR_SUCCESS_URL: "https://app.example.com/ok",
				},
				{} as Database,
				{ nodeEnv: "production" }
			)
		).toThrow("Email verification is required in production");
	});

	test("polar success redirect: Expo Go only outside production", () => {
		expect(
			allowedNativeProtocols({
				nativeAppOrigins: ["alchemy://"],
				nodeEnv: "production",
			}).has("exp:")
		).toBe(false);
		expect(
			allowedNativeProtocols({
				nativeAppOrigins: ["alchemy://"],
				nodeEnv: "development",
			}).has("exp:")
		).toBe(true);
	});
});

describe("F1 notifications", () => {
	test("secret box round-trips and rejects tampering / other keys", () => {
		const box = new SecretBox(SECRET, "test");
		const sealed = box.seal("https://hooks.example.com/abc");
		expect(sealed).not.toContain("hooks.example.com");
		expect(box.open(sealed)).toBe("https://hooks.example.com/abc");
		expect(new SecretBox("t".repeat(32), "test").open(sealed)).toBeNull();
		expect(new SecretBox(SECRET, "other").open(sealed)).toBeNull();
		const parts = sealed.split(".");
		parts[3] = `${parts[3]?.slice(0, -2)}AA`;
		expect(box.open(parts.join("."))).toBeNull();
		expect(box.open("garbage")).toBeNull();
	});

	test("private destinations are refused", async () => {
		expect(isPrivateAddress("10.1.2.3")).toBe(true);
		expect(isPrivateAddress("169.254.169.254")).toBe(true);
		expect(isPrivateAddress("172.20.0.1")).toBe(true);
		expect(isPrivateAddress("100.70.0.1")).toBe(true);
		expect(isPrivateAddress("::1")).toBe(true);
		expect(isPrivateAddress("fd00::1")).toBe(true);
		expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
		expect(isPrivateAddress("8.8.8.8")).toBe(false);
		expect(isPrivateAddress("2606:4700::1111")).toBe(false);
		await expect(assertPublicUrl("https://127.0.0.1/hook")).rejects.toThrow(
			"private"
		);
		await expect(
			assertPublicUrl("https://evil.example/hook", () =>
				Promise.resolve(["93.184.216.34", "10.0.0.5"])
			)
		).rejects.toThrow("private");
		await expect(
			assertPublicUrl("https://ok.example/hook", () =>
				Promise.resolve(["93.184.216.34"])
			)
		).resolves.toEqual(["93.184.216.34"]);
	});

	test("IPv6 literals embedding private IPv4 addresses are refused", async () => {
		for (const url of [
			"https://[::ffff:169.254.169.254]/x",
			"https://[::ffff:127.0.0.1]/",
			"https://[::127.0.0.1]/",
			"https://[64:ff9b::a9fe:a9fe]/",
			"https://[2002:7f00:1::]/",
			"https://[fec0::1]/",
			"https://[100::1]/",
			"https://[2001:db8::1]/",
		]) {
			await expect(assertPublicUrl(url)).rejects.toThrow("private");
		}
		expect(isPrivateAddress("::ffff:a9fe:a9fe")).toBe(true);
		expect(isPrivateAddress("fe80::1%eth0")).toBe(true);
		expect(isPrivateAddress("::")).toBe(true);
		// Public IPv4 behind NAT64 / 6to4 stays allowed.
		expect(isPrivateAddress("64:ff9b::808:808")).toBe(false);
		expect(isPrivateAddress("2002:808:808::1")).toBe(false);
		expect(isPrivateAddress("not-an-ip")).toBe(true);
	});

	test("the connection re-checks DNS, so a rebinding host is refused", async () => {
		let lookups = 0;
		const rebinding = () => {
			lookups += 1;
			return Promise.resolve(lookups === 1 ? ["93.184.216.34"] : ["127.0.0.1"]);
		};
		const failure = await deliver(
			{ email: null, resolveHost: rebinding, webUrl: "https://app.test" },
			{
				kind: "webhook",
				secret: "whsec_test",
				target: "https://rebind.test/x",
			},
			payload
		).catch((error: unknown) => error);
		expect(lookups).toBe(2);
		expect(failure).toBeInstanceOf(DeliveryError);
		expect((failure as DeliveryError).message).toBe(
			"rebind.test resolves to a private address"
		);
	});

	test("activity maps to notification events", () => {
		const entry = (type: string, metadata: Record<string, unknown> = {}) => ({
			createdAt: new Date(),
			message: "msg",
			metadata,
			serverId: SERVER_ID,
			type,
		});
		expect(notificationForActivity(entry("power.crashed"))?.event).toBe(
			"server.crashed"
		);
		expect(
			notificationForActivity(entry("provision.wake.succeeded"))?.event
		).toBe("server.woke");
		expect(
			notificationForActivity(
				entry("provision.hibernate.succeeded", { reason: "plan_change" })
			)
		).toBeNull();
		expect(
			notificationForActivity(entry("schedule.run", { status: "failed" }))
				?.event
		).toBe("schedule.failed");
		expect(
			notificationForActivity(entry("schedule.run", { status: "succeeded" }))
		).toBeNull();
		expect(
			notificationForActivity(entry("server.disk_low", { level: 98 }))?.severity
		).toBe("critical");
		expect(
			notificationForActivity(
				entry("billing.suspended", { paymentFailed: true })
			)?.event
		).toBe("billing.payment_failed");
		expect(notificationForActivity(entry("billing.suspended"))).toBeNull();
		expect(notificationForActivity(entry("constructor"))).toBeNull();
	});

	test("revoke-disabled schedules notify; easing disk levels do not", () => {
		const entry = (type: string, metadata: Record<string, unknown> = {}) => ({
			createdAt: new Date(),
			message: "msg",
			metadata,
			serverId: SERVER_ID,
			type,
		});
		const revoked = notificationForActivity(
			entry("schedules.disabled_on_revoke", { scheduleIds: ["s1"] })
		);
		expect(revoked?.event).toBe("schedule.failed");
		expect(revoked?.data).toEqual({
			reason: "creator_lost_permission",
			scheduleIds: ["s1"],
		});
		expect(
			notificationForActivity(
				entry("server.disk_low", { level: 95, previousLevel: 98 })
			)
		).toBeNull();
		expect(
			notificationForActivity(
				entry("server.disk_low", { level: 85, previousLevel: 95 })
			)
		).toBeNull();
		const rising = notificationForActivity(
			entry("server.disk_low", { level: 98, previousLevel: 95 })
		);
		expect(rising?.event).toBe("disk.low");
		expect(rising?.severity).toBe("critical");
		expect(
			notificationForActivity(
				entry("server.disk_low", { level: 85, previousLevel: null })
			)?.severity
		).toBe("warning");
	});

	test("crash loops are reported once per run of crashes", () => {
		const detector = new CrashLoopDetector();
		const results: boolean[] = [];
		for (let i = 0; i < CRASH_LOOP_CRASHES + 1; i += 1) {
			results.push(detector.record("s", i * 1000));
		}
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(results[CRASH_LOOP_CRASHES - 1]).toBe(true);
		// Crashes spread over more than the window never loop.
		const spread = new CrashLoopDetector();
		for (let i = 0; i < 10; i += 1) {
			expect(spread.record("s", i * 4 * 60_000)).toBe(false);
		}
	});

	test("backoff grows and is capped", () => {
		expect(notificationBackoffMs(1)).toBe(30_000);
		expect(notificationBackoffMs(2)).toBe(60_000);
		expect(notificationBackoffMs(50)).toBe(60 * 60_000);
	});

	const payload: NotificationPayload = buildPayload("out_1", {
		data: { level: 95 },
		event: "disk.low",
		message: "Disk 95% full",
		occurredAt: new Date("2026-10-23T10:00:00Z"),
		server: { id: SERVER_ID, name: "My server" },
	});
	const publicHost = () => Promise.resolve(["93.184.216.34"]);

	test("webhook deliveries are signed and verifiable", async () => {
		let request: { body: string; headers: Headers } | null = null;
		const fakeFetch = ((_url: string, init: RequestInit) => {
			request = {
				body: String(init.body),
				headers: new Headers(init.headers),
			};
			return Promise.resolve(new Response(null, { status: 204 }));
		}) as unknown as typeof fetch;
		await deliver(
			{
				email: null,
				fetch: fakeFetch,
				resolveHost: publicHost,
				webUrl: "https://app.test",
			},
			{ kind: "webhook", secret: "whsec_test", target: "https://hooks.test/x" },
			payload
		);
		const sent = request as unknown as { body: string; headers: Headers };
		expect(JSON.parse(sent.body)).toEqual(payload);
		expect(sent.headers.get("X-Alchemy-Delivery")).toBe("out_1");
		expect(sent.headers.get("X-Alchemy-Event")).toBe("disk.low");
		const header = sent.headers.get(SIGNATURE_HEADER) ?? "";
		expect(
			await verifyWebhookSignature({
				body: sent.body,
				header,
				secret: "whsec_test",
			})
		).toBe(true);
		expect(
			await verifyWebhookSignature({
				body: `${sent.body} `,
				header,
				secret: "whsec_test",
			})
		).toBe(false);
	});

	test("discord embeds are coloured by severity and mention nobody", () => {
		const body = discordBody(payload, "https://app.test") as {
			allowed_mentions: unknown;
			embeds: { color: number; url: string }[];
		};
		expect(body.allowed_mentions).toEqual({ parse: [] });
		expect(body.embeds[0]?.color).toBe(0xf5_9e_0b);
		expect(body.embeds[0]?.url).toBe(`https://app.test/servers/${SERVER_ID}`);
	});

	test("rate limits carry retry-after; other errors do not", async () => {
		const respond = (status: number, headers: Record<string, string> = {}) =>
			(() =>
				Promise.resolve(
					new Response("nope", { headers, status })
				)) as unknown as typeof fetch;
		const deps = {
			email: null,
			resolveHost: publicHost,
			webUrl: "https://app.test",
		};
		const target = {
			kind: "discord" as const,
			secret: null,
			target: "https://discord.com/api/webhooks/1/abc",
		};
		const limited = await deliver(
			{ ...deps, fetch: respond(429, { "retry-after": "7" }) },
			target,
			payload
		).catch((error: unknown) => error);
		expect(limited).toBeInstanceOf(DeliveryError);
		expect((limited as DeliveryError).retryAfterMs).toBe(7000);
		const failed = await deliver(
			{ ...deps, fetch: respond(404) },
			target,
			payload
		).catch((error: unknown) => error);
		expect((failed as DeliveryError).retryAfterMs).toBeNull();
		// The response body is never echoed into the channel's error.
		expect((failed as DeliveryError).message).toBe("HTTP 404");
		const refused = await deliver(
			{
				...deps,
				fetch: (() =>
					Promise.reject(
						new Error("connect ECONNREFUSED 10.0.0.1:6379")
					)) as unknown as typeof fetch,
			},
			target,
			payload
		).catch((error: unknown) => error);
		expect((refused as DeliveryError).message).toBe("Request failed");
	});
});
