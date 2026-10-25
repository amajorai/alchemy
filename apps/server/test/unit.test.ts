import { describe, expect, test } from "bun:test";
import {
	maskVariables,
	mergeVariables,
	SECRET_MASK,
	validateVariables,
} from "@alchemy/db/variables";
import { GAMES } from "@alchemy/shared/games";

import { ApiHttpError, toApiHttpError } from "../src/lib/errors";
import { TokenBucketLimiter } from "../src/lib/rate-limit";
import {
	redactSecrets,
	restoreRedacted,
	scrubValues,
	secretVariableValues,
} from "../src/lib/redact";
import { buildRuntimeConfig } from "../src/lib/runtime-config";
import { generateSlug } from "../src/lib/slug";
import {
	generateAgentToken,
	hashToken,
	matchTokenHash,
	verifyToken,
} from "../src/lib/tokens";
import { parseStackOutputs } from "../src/provisioner/drivers/alchemy";
import { stripAnsi } from "../src/provisioner/job-log";
import {
	retryDelayMs,
	statusAfterFailure,
	statusAfterSuccess,
} from "../src/provisioner/lifecycle";
import { buildCatalog } from "../src/routes/catalog";
import { isAllowedOrigin, socketOrigins } from "../src/routes/socket";
import {
	joinUploadPath,
	sanitizeUploadName,
	UploadPathError,
} from "../src/routes/upload-paths";
import { assertOwnership } from "../src/services/ownership";
import { RpcError } from "../src/tunnel/rpc";

const PATTERN_1 = /^[A-Za-z0-9_-]{43}$/;
const PATTERN_2 = /^[a-f0-9]{64}$/;
const PATTERN_3 = /^[a-z0-9-]{3,40}$/;

describe("agent tokens", () => {
	test("generates 32-byte base64url tokens", () => {
		const token = generateAgentToken();
		expect(token).toMatch(PATTERN_1);
		expect(generateAgentToken()).not.toBe(token);
	});

	test("hashes with sha256 hex and verifies timing-safely", () => {
		const token = generateAgentToken();
		const hash = hashToken(token);
		expect(hash).toMatch(PATTERN_2);
		expect(verifyToken(token, hash)).toBe(true);
		expect(verifyToken(`${token}x`, hash)).toBe(false);
		expect(verifyToken(token, null)).toBe(false);
		expect(verifyToken(token, "not-a-hash")).toBe(false);
	});

	test("matches the current or the pending (rotated) hash", () => {
		const current = generateAgentToken();
		const next = generateAgentToken();
		const hashes = [hashToken(current), hashToken(next)];
		expect(matchTokenHash(current, hashes)).toBe(0);
		expect(matchTokenHash(next, hashes)).toBe(1);
		expect(matchTokenHash(generateAgentToken(), hashes)).toBe(-1);
		expect(matchTokenHash(next, [null, hashToken(next)])).toBe(1);
	});
});

describe("ownership guard", () => {
	const server = { status: "active", userId: "u1" };
	test("returns the server for its owner", () => {
		expect(assertOwnership(server, "u1")).toBe(server);
	});
	test("404s for other users, missing and deleted servers", () => {
		for (const [candidate, user] of [
			[server, "u2"],
			[null, "u1"],
			[{ status: "deleted", userId: "u1" }, "u1"],
		] as const) {
			try {
				assertOwnership(candidate, user);
				throw new Error("expected 404");
			} catch (error) {
				expect(error).toBeInstanceOf(ApiHttpError);
				expect((error as ApiHttpError).status).toBe(404);
			}
		}
	});
});

describe("secret variables", () => {
	test("masks only non-empty secrets", () => {
		const masked = maskVariables("tf2", {
			SRCDS_HOSTNAME: "My server",
			SRCDS_PW: "",
			SRCDS_RCONPW: "hunter2",
		});
		expect(masked).toEqual({
			SRCDS_HOSTNAME: "My server",
			SRCDS_PW: "",
			SRCDS_RCONPW: SECRET_MASK,
		});
	});

	test("PATCH with the mask keeps the old secret; empty resets", () => {
		const previous = new Map([
			["SRCDS_RCONPW", "hunter2"],
			["SRCDS_HOSTNAME", "Old"],
		]);
		const merged = mergeVariables("tf2", previous, {
			SRCDS_HOSTNAME: "",
			SRCDS_MAXPLAYERS: "32",
			SRCDS_RCONPW: SECRET_MASK,
		});
		expect(merged).toEqual({ SRCDS_MAXPLAYERS: "32", SRCDS_RCONPW: "hunter2" });
	});

	test("validates against the catalog", () => {
		const issues = validateVariables(GAMES["minecraft-java"], {
			DIFFICULTY: "nightmare",
			MAX_PLAYERS: "lots",
			NOPE: "x",
			ONLINE_MODE: "yes",
			TYPE: "PAPER",
		});
		expect(issues.map((i) => i.key).sort()).toEqual([
			"DIFFICULTY",
			"MAX_PLAYERS",
			"NOPE",
			"ONLINE_MODE",
		]);
		expect(
			validateVariables(GAMES.cs2, {
				CS2_RCONPW: SECRET_MASK,
				CS2_STARTMAP: "de_inferno",
			})
		).toEqual([]);
		expect(validateVariables(GAMES.cs2, { CS2_STARTMAP: "a\nb" })).toHaveLength(
			1
		);
	});
});

describe("provisioner lifecycle", () => {
	test("deploy success depends on agent connection", () => {
		expect(
			statusAfterSuccess("deploy", {
				agentConnected: true,
				powerState: "running",
				suspended: false,
			}).status
		).toBe("active");
		expect(
			statusAfterSuccess("deploy", {
				agentConnected: true,
				powerState: "installing",
				suspended: false,
			}).status
		).toBe("installing");
		expect(
			statusAfterSuccess("deploy", {
				agentConnected: false,
				powerState: null,
				suspended: false,
			}).status
		).toBe("provisioning");
		expect(
			statusAfterSuccess("wake", {
				agentConnected: false,
				powerState: null,
				suspended: false,
			}).status
		).toBe("waking");
	});
	test("hibernate/destroy success", () => {
		expect(
			statusAfterSuccess("hibernate", {
				agentConnected: false,
				powerState: null,
				suspended: false,
			}).status
		).toBe("hibernated");
		expect(
			statusAfterSuccess("hibernate", {
				agentConnected: false,
				powerState: null,
				suspended: true,
			}).status
		).toBe("suspended");
		expect(
			statusAfterSuccess("destroy", {
				agentConnected: false,
				powerState: null,
				suspended: false,
			}).status
		).toBe("deleted");
	});
	test("failures retry with backoff, then error", () => {
		expect(retryDelayMs(1)).toBe(30_000);
		expect(retryDelayMs(2)).toBe(60_000);
		expect(retryDelayMs(20)).toBe(600_000);
		const retry = statusAfterFailure("deploy", "boom", {
			attempt: 1,
			delayMs: 30_000,
			maxAttempts: 3,
			willRetry: true,
		});
		expect(retry.status).toBe("provisioning");
		expect(retry.statusMessage).toContain("retrying in 30s");
		const final = statusAfterFailure("hibernate", "boom", {
			attempt: 3,
			delayMs: 0,
			maxAttempts: 3,
			willRetry: false,
		});
		expect(final).toEqual({
			status: "error",
			statusMessage: "Hibernate failed: boom",
		});
	});
});

describe("misc helpers", () => {
	test("token bucket", () => {
		let now = 0;
		const limiter = new TokenBucketLimiter({
			capacity: 2,
			now: () => now,
			refillPerSecond: 1,
		});
		expect(limiter.take("u")).toBe(0);
		expect(limiter.take("u")).toBe(0);
		expect(limiter.take("u")).toBe(1);
		expect(limiter.take("other")).toBe(0);
		now += 1000;
		expect(limiter.take("u")).toBe(0);
	});

	test("upload names keep relative paths and reject traversal", () => {
		expect(sanitizeUploadName("plugins/Essentials/config.yml")).toBe(
			"plugins/Essentials/config.yml"
		);
		expect(sanitizeUploadName("a\\b\\./c.txt")).toBe("a/b/c.txt");
		expect(joinUploadPath("/world//", "x.dat")).toBe("world/x.dat");
		expect(joinUploadPath("", "x.dat")).toBe("x.dat");
		expect(() => sanitizeUploadName("../etc/passwd")).toThrow(UploadPathError);
		expect(() => sanitizeUploadName("a/../../b")).toThrow(UploadPathError);
		expect(() => sanitizeUploadName("bad\u0000name")).toThrow(UploadPathError);
		expect(() => joinUploadPath("../x", "a")).toThrow(UploadPathError);
	});

	test("slugs match the stack contract", () => {
		for (const game of [
			"minecraft-java",
			"minecraft-bedrock",
			"tf2",
			"cs2",
		] as const) {
			expect(generateSlug(game)).toMatch(PATTERN_3);
		}
	});

	test("rpc errors map to HTTP statuses", () => {
		expect(toApiHttpError(new RpcError("agent_offline", "x")).status).toBe(503);
		expect(toApiHttpError(new RpcError("not_found", "x")).status).toBe(404);
		expect(toApiHttpError(new RpcError("timeout", "x")).status).toBe(504);
		expect(toApiHttpError(new Error("secret detail")).message).toBe(
			"Internal server error"
		);
	});

	test("runtime config from catalog + plan", () => {
		const config = buildRuntimeConfig({
			desiredState: "running",
			gameId: "minecraft-java",
			localPort: null,
			planId: "ember",
			variables: new Map([["MOTD", "hi"]]),
		});
		expect(config.memoryLimitMb).toBe(8192 - 768);
		expect(config.cpuLimit).toBe(4);
		expect(config.env.MEMORY).toBe("7424M");
		expect(config.env.MOTD).toBe("hi");
		expect(config.ports).toEqual([
			{ port: 25_565, protocol: "tcp", public: true },
			{ port: 25_575, protocol: "tcp", public: false },
		]);
		expect(config.container.capAdd).toContain("SETUID");
		expect(config.container.pidsLimit).toBe(2048);
		expect(config.autoStart).toBe(true);
		const local = buildRuntimeConfig({
			desiredState: "hibernated",
			gameId: "tf2",
			localPort: 41_000,
			planId: "spark",
			variables: new Map(),
		});
		expect(local.autoStart).toBe(false);
		expect(local.env.FAKE_GAME_PORT).toBe("41000");
		expect(local.ports).toEqual([
			{ port: 41_000, protocol: "tcp", public: true },
		]);
		expect(local.query).toBe("minecraft");
	});

	test("catalog only lists plans that support a game", () => {
		const catalog = buildCatalog("disabled");
		expect(catalog.billingMode).toBe("free");
		expect(catalog.plans.length).toBeGreaterThan(0);
		for (const plan of catalog.plans) {
			expect(plan.supportedGames.length).toBeGreaterThan(0);
		}
		expect(catalog.games).toHaveLength(4);
	});

	test("alchemy output parsing and ANSI stripping", () => {
		const outputs = parseStackOutputs(
			'\u001b[32m✓\u001b[0m deployed\n  ipv4: "1.2.3.4"\n  "serverId": 12345,\n  ipv6: null\n'
		);
		expect(outputs).toEqual({ ipv4: "1.2.3.4", serverId: "12345" });
		expect(stripAnsi("\u001b[1;31mred\u001b[0m")).toBe("red");
	});

	test("websocket origin check", () => {
		expect(isAllowedOrigin(undefined, ["http://localhost:3001"])).toBe(true);
		expect(
			isAllowedOrigin("http://localhost:3001", ["http://localhost:3001"])
		).toBe(true);
		expect(
			isAllowedOrigin("https://evil.example", ["http://localhost:3001"])
		).toBe(false);
	});

	test("websocket origins include the API's own origins (native apps)", () => {
		const allowed = socketOrigins({
			betterAuthUrl: "https://auth.example.com/",
			corsOrigins: ["https://app.example.com", "tauri://localhost"],
			publicApiUrl: "https://api.example.com//",
		});
		expect(allowed).toEqual([
			"https://app.example.com",
			"tauri://localhost",
			"https://api.example.com",
			"https://auth.example.com",
		]);
		// React Native sends the socket URL's own origin.
		expect(isAllowedOrigin("https://api.example.com", allowed)).toBe(true);
		expect(isAllowedOrigin("https://auth.example.com", allowed)).toBe(true);
		expect(isAllowedOrigin("https://app.example.com", allowed)).toBe(true);
		expect(isAllowedOrigin("tauri://localhost", allowed)).toBe(true);
		expect(isAllowedOrigin("evil://localhost", allowed)).toBe(false);
		expect(isAllowedOrigin("null", allowed)).toBe(false);
		// Cross-site browser pages are still rejected.
		expect(isAllowedOrigin("https://evil.example", allowed)).toBe(false);
		expect(isAllowedOrigin("https://api.example.com.evil.io", allowed)).toBe(
			false
		);
		expect(
			socketOrigins({
				betterAuthUrl: "https://api.example.com",
				corsOrigins: ["https://api.example.com/"],
				publicApiUrl: "https://api.example.com",
			})
		).toEqual(["https://api.example.com"]);
	});
});

describe("AI file redaction", () => {
	const original = [
		"motd=Hello",
		"rcon.password=hunter2",
		"api_token: abc",
		"server-port=25565",
	].join("\n");

	test("hides secret values but keeps other lines", () => {
		const redacted = redactSecrets(original);
		expect(redacted).not.toContain("hunter2");
		expect(redacted).not.toContain("abc");
		expect(redacted).toContain("rcon.password=[redacted]");
		expect(redacted).toContain("motd=Hello");
		expect(redacted).toContain("server-port=25565");
	});

	test("restores real secrets when the model writes back a redacted copy", () => {
		const edited = redactSecrets(original).replace("motd=Hello", "motd=Hi");
		const restored = restoreRedacted(edited, original);
		expect(restored).toContain("rcon.password=hunter2");
		expect(restored).toContain("api_token: abc");
		expect(restored).toContain("motd=Hi");
		// An explicitly new value is kept.
		expect(restoreRedacted("rcon.password=newpass", original)).toBe(
			"rcon.password=newpass"
		);
	});

	test("hides Source-style whitespace-separated cvars", () => {
		const cfg = [
			'hostname "My server"',
			'rcon_password "Abc123secret"',
			"sv_password x",
			"sv_setsteamaccount TOKEN123",
			"password =",
		].join("\n");
		const redacted = redactSecrets(cfg);
		expect(redacted).not.toContain("Abc123secret");
		expect(redacted).not.toContain("TOKEN123");
		expect(redacted.split("\n")).toEqual([
			'hostname "My server"',
			"rcon_password [redacted]",
			"sv_password [redacted]",
			"sv_setsteamaccount [redacted]",
			// No value, nothing to hide.
			"password =",
		]);
		expect(
			restoreRedacted(
				'hostname "a"\nrcon_password [redacted]',
				'rcon_password "Abc"'
			)
		).toBe('hostname "a"\nrcon_password "Abc"');
	});

	test("scrubs the server's own secret variable values anywhere", () => {
		const values = secretVariableValues({
			gameId: "cs2",
			variables: new Map([["CS2_RCONPW", "generated-rcon-secret"]]),
		});
		expect(values).toContain("generated-rcon-secret");
		expect(
			scrubValues("exec +rcon_password generated-rcon-secret", values)
		).toBe("exec +rcon_password [redacted]");
	});
});
