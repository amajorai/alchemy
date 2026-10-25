import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import {
	GameServerStackEnvSchema,
	HealthReadyDtoSchema,
	JobDetailDtoSchema,
	JobSummaryDtoSchema,
	ServerSocketMessageSchema,
} from "./api";
import {
	DEFAULT_CONTAINER_CAP_ADD,
	DEFAULT_CONTAINER_PIDS_LIMIT,
	GAME_LIST,
	GAMES,
	GameDefinitionSchema,
	gameContainerLimits,
	generatedVariableKeys,
	hasPublicRcon,
	ImageReferenceSchema,
	imageRepository,
	isDigestPinnedImage,
	isWeakSecret,
	pinImageDigest,
	resolveGameEnv,
} from "./games";
import {
	computeWebhookSignature,
	formatSignatureHeader,
	isValidNotificationTarget,
	maskNotificationTarget,
	NOTIFICATION_EVENT_INFO,
	NOTIFICATION_EVENTS,
	NotificationChannelInputSchema,
	parseSignatureHeader,
	verifyWebhookSignature,
} from "./notifications";
import { PLAN_LIST, PLANS, planSupportsGame } from "./plans";
import { PLAYERS_MAX, PlayersSnapshotSchema } from "./players";
import {
	AGENT_FEATURES,
	AGENT_MAX_PAYLOAD_BYTES,
	AGENT_MAX_RPC_RESULT_BYTES,
	AgentToControlMessageSchema,
	CONSOLE_EVENT_MAX_LINES,
	CONSOLE_LINE_MAX_CHARS,
	ControlToAgentMessageSchema,
	DISK_LEVELS,
	diskLevelFor,
	ERROR_MESSAGE_MAX_CHARS,
	GameRuntimeConfigSchema,
	hasAgentFeature,
	RpcErrorCodeSchema,
	RpcMethods,
	TEXT_FILE_MAX_BYTES,
} from "./protocol";
import {
	CreateScheduleInputSchema,
	ScheduleDtoSchema,
	ScheduleStepSchema,
} from "./schedules";
import { WakeRequestSchema } from "./waker";

const DIGEST = `sha256:${"ab".repeat(32)}`;
const HEX_64 = /^[a-f0-9]{64}$/;

const HELLO = {
	agentVersion: "3.0.0",
	features: ["players"],
	hostname: "gs-abc",
	protocolVersion: 1,
	publicIpv4: "203.0.113.7",
	publicIpv6: "2001:db8::1",
	serverId: "6650c0ffee0000000000abcd",
	state: "running",
	type: "hello",
} as const;

/** A runtime config as sent by a pre-v3 control plane (no `public`, no `container`). */
const V2_CONFIG = {
	autoStart: true,
	cpuLimit: 2,
	dataMountPath: "/data",
	env: {},
	fileOwner: "1000:1000",
	gameId: "minecraft-java",
	image: "itzg/minecraft-server:latest",
	memoryLimitMb: 1024,
	ports: [{ port: 25_565, protocol: "tcp" }],
	query: "minecraft",
	startedPattern: "Done",
	stopCommand: "stop",
};

describe("protocol: v3 features and limits", () => {
	test("new agent features are advertised constants", () => {
		for (const feature of [
			"disk-events",
			"owned-reads",
			"hardened-runtime",
		] as const) {
			expect(AGENT_FEATURES).toContain(feature);
		}
		expect(hasAgentFeature(["disk-events"], "disk-events")).toBe(true);
		expect(hasAgentFeature(undefined, "disk-events")).toBe(false);
		expect(hasAgentFeature(["players"], "owned-reads")).toBe(false);
	});

	test("payload limits leave room for the largest legitimate frames", () => {
		expect(AGENT_MAX_PAYLOAD_BYTES).toBe(2 * 1024 * 1024);
		expect(AGENT_MAX_RPC_RESULT_BYTES).toBeGreaterThan(TEXT_FILE_MAX_BYTES);
	});

	test("disk_full is an RPC error code", () => {
		expect(RpcErrorCodeSchema.parse("disk_full")).toBe("disk_full");
	});
});

describe("protocol: bounded agent frames (H10)", () => {
	test("a v2 hello still parses", () => {
		expect(AgentToControlMessageSchema.safeParse(HELLO).success).toBe(true);
		const { features: _features, ...noFeatures } = HELLO;
		expect(
			AgentToControlMessageSchema.safeParse({
				...noFeatures,
				publicIpv4: null,
				publicIpv6: null,
			}).success
		).toBe(true);
	});

	test("hello rejects invalid IPs and oversized identity fields", () => {
		const bad = [
			{ publicIpv4: "not-an-ip" },
			{ publicIpv4: "2001:db8::1" },
			{ publicIpv6: "203.0.113.7" },
			{ hostname: "h".repeat(254) },
			{ agentVersion: "v".repeat(65) },
			{ features: Array.from({ length: 65 }, (_, i) => `f${i}`) },
			{ serverId: "s".repeat(129) },
		];
		for (const patch of bad) {
			expect(
				AgentToControlMessageSchema.safeParse({ ...HELLO, ...patch }).success
			).toBe(false);
		}
	});

	test("console events: long lines are truncated, too many lines rejected", () => {
		const parsed = AgentToControlMessageSchema.parse({
			payload: {
				event: "console",
				lines: ["x".repeat(CONSOLE_LINE_MAX_CHARS + 100), "ok"],
			},
			ts: 1,
			type: "event",
		});
		expect(parsed.type === "event" && parsed.payload.event === "console").toBe(
			true
		);
		if (parsed.type === "event" && parsed.payload.event === "console") {
			expect(parsed.payload.lines[0]?.length).toBe(CONSOLE_LINE_MAX_CHARS);
			expect(parsed.payload.lines[1]).toBe("ok");
		}
		expect(
			AgentToControlMessageSchema.safeParse({
				payload: {
					event: "console",
					lines: Array.from({ length: CONSOLE_EVENT_MAX_LINES + 1 }, () => ""),
				},
				ts: 1,
				type: "event",
			}).success
		).toBe(false);
	});

	test("rpc error messages are truncated", () => {
		const parsed = AgentToControlMessageSchema.parse({
			error: { code: "disk_full", message: "m".repeat(5000) },
			id: "abc-1",
			ok: false,
			type: "rpc_result",
		});
		expect(
			parsed.type === "rpc_result" ? parsed.error?.message.length : 0
		).toBe(ERROR_MESSAGE_MAX_CHARS);
	});

	test("player lists are bounded and long names truncated", () => {
		const player = {
			durationSeconds: null,
			name: "n".repeat(100),
			pingMs: null,
			score: null,
			steamId: null,
			userId: null,
			uuid: null,
		};
		const snapshot = {
			fetchedAt: 1,
			max: 10,
			online: 1,
			players: [player],
			source: "rcon",
			supported: true,
		};
		expect(PlayersSnapshotSchema.parse(snapshot).players[0]?.name.length).toBe(
			64
		);
		expect(
			PlayersSnapshotSchema.safeParse({
				...snapshot,
				players: Array.from({ length: PLAYERS_MAX + 1 }, () => player),
			}).success
		).toBe(false);
	});
});

describe("protocol: disk events (H9)", () => {
	test("disk event parses with a level or null (cleared)", () => {
		for (const level of [...DISK_LEVELS, null]) {
			expect(
				AgentToControlMessageSchema.safeParse({
					payload: { event: "disk", level, usedPct: 90.5 },
					ts: 1,
					type: "event",
				}).success
			).toBe(true);
		}
		expect(
			AgentToControlMessageSchema.safeParse({
				payload: { event: "disk", level: 90, usedPct: 90 },
				ts: 1,
				type: "event",
			}).success
		).toBe(false);
	});

	test("diskLevelFor picks the highest reached threshold", () => {
		expect(diskLevelFor(10)).toBeNull();
		expect(diskLevelFor(85)).toBe(85);
		expect(diskLevelFor(97.9)).toBe(95);
		expect(diskLevelFor(100)).toBe(98);
	});

	test("backup.create takes an optional scheduleId echoed in Backup", () => {
		const { params, result } = RpcMethods["backup.create"];
		expect(params.parse({ name: "b" })).toEqual({ name: "b" });
		expect(params.parse({ name: "b", scheduleId: "s1" }).scheduleId).toBe("s1");
		const backup = result.parse({
			createdAt: 1,
			id: `bk_${"a".repeat(64)}`,
			name: "b",
			scheduleId: "s1",
			sizeBytes: 1,
			status: "ready",
		});
		expect(backup.scheduleId).toBe("s1");
	});
});

describe("protocol: runtime config (H2)", () => {
	test("a pre-v3 config gets public ports and default container settings", () => {
		const parsed = GameRuntimeConfigSchema.parse(V2_CONFIG);
		expect(parsed.ports).toEqual([
			{ port: 25_565, protocol: "tcp", public: true },
		]);
		expect(parsed.container).toEqual({
			capAdd: [...DEFAULT_CONTAINER_CAP_ADD],
			pidsLimit: DEFAULT_CONTAINER_PIDS_LIMIT,
		});
		expect(
			ControlToAgentMessageSchema.safeParse({
				config: V2_CONFIG,
				protocolVersion: 1,
				type: "welcome",
			}).success
		).toBe(true);
	});

	test("container settings are validated", () => {
		expect(
			GameRuntimeConfigSchema.safeParse({
				...V2_CONFIG,
				container: { capAdd: ["sys_admin"], pidsLimit: 2048 },
			}).success
		).toBe(false);
		expect(
			GameRuntimeConfigSchema.safeParse({
				...V2_CONFIG,
				container: { capAdd: [], pidsLimit: 1 },
			}).success
		).toBe(false);
	});
});

describe("games: images (H5)", () => {
	test("tag and digest references are accepted", () => {
		for (const ref of [
			"itzg/minecraft-server:latest",
			`itzg/minecraft-server@${DIGEST}`,
			`ghcr.io/org/image:1.2.3@${DIGEST}`,
			"localhost:5000/game",
			"redis",
		]) {
			expect(ImageReferenceSchema.safeParse(ref).success).toBe(true);
		}
		for (const ref of ["", "UPPER/case", "a b", "x@sha256:short"]) {
			expect(ImageReferenceSchema.safeParse(ref).success).toBe(false);
		}
	});

	test("digest helpers", () => {
		expect(isDigestPinnedImage("itzg/minecraft-server:latest")).toBe(false);
		expect(isDigestPinnedImage(`itzg/minecraft-server@${DIGEST}`)).toBe(true);
		expect(imageRepository("itzg/minecraft-server:latest")).toBe(
			"itzg/minecraft-server"
		);
		expect(imageRepository("localhost:5000/game:1")).toBe(
			"localhost:5000/game"
		);
		expect(imageRepository(`a/b:tag@${DIGEST}`)).toBe("a/b");
		expect(pinImageDigest("cm2network/tf2:latest", DIGEST)).toBe(
			`cm2network/tf2@${DIGEST}`
		);
		expect(() => pinImageDigest("cm2network/tf2", "sha256:nope")).toThrow();
	});

	test("every catalog game has a valid image, tag reference and limits", () => {
		for (const game of GAME_LIST) {
			expect(GameDefinitionSchema.safeParse(game).success).toBe(true);
			expect(imageRepository(game.image)).toBe(imageRepository(game.imageTag));
			expect(isDigestPinnedImage(game.imageTag)).toBe(false);
			const limits = gameContainerLimits(game);
			expect(limits.pidsLimit).toBeGreaterThan(0);
			expect(limits.capAdd.length).toBeGreaterThan(0);
		}
	});
});

describe("games: secrets (H1)", () => {
	test("public-RCON games generate their RCON password", () => {
		expect(generatedVariableKeys(GAMES.cs2)).toEqual(["CS2_RCONPW"]);
		expect(generatedVariableKeys(GAMES.tf2)).toEqual(["SRCDS_RCONPW"]);
		for (const game of GAME_LIST) {
			if (hasPublicRcon(game)) {
				expect(generatedVariableKeys(game).length).toBeGreaterThan(0);
			}
		}
		expect(hasPublicRcon(GAMES["minecraft-java"])).toBe(false);
	});

	test("forceEmpty variables are passed even when empty", () => {
		const env = resolveGameEnv(GAMES.tf2, {}, { memoryMb: 1024 });
		expect(env.SRCDS_PW).toBe("");
		expect("SRCDS_RCONPW" in env).toBe(false);
		expect(
			resolveGameEnv(GAMES.tf2, { SRCDS_PW: "pw" }, { memoryMb: 1024 }).SRCDS_PW
		).toBe("pw");
	});

	test("weak secrets", () => {
		expect(isWeakSecret("changeme")).toBe(true);
		expect(isWeakSecret(" ChangeMe ")).toBe(true);
		expect(isWeakSecret("")).toBe(true);
		expect(isWeakSecret(undefined)).toBe(true);
		expect(isWeakSecret("x7Hk2")).toBe(false);
	});
});

describe("plans (U1)", () => {
	test("PLAN_LIST is sorted by monthly price", () => {
		const prices = PLAN_LIST.map((plan) => plan.priceMonthlyCents);
		expect(prices).toEqual([...prices].sort((a, b) => a - b));
		expect(PLAN_LIST.length).toBe(Object.keys(PLANS).length);
	});

	test("every game's recommended plan supports it", () => {
		for (const game of GAME_LIST) {
			const plan = PLANS[game.recommendedPlan];
			expect(planSupportsGame(plan, game)).toBe(true);
		}
	});
});

describe("schedules (H6, H9)", () => {
	test("backup steps take keepLast 1..20", () => {
		expect(
			ScheduleStepSchema.parse({ keepLast: 7, type: "backup" })
		).toMatchObject({ keepLast: 7, type: "backup" });
		for (const keepLast of [0, 21, 1.5]) {
			expect(
				ScheduleStepSchema.safeParse({ keepLast, type: "backup" }).success
			).toBe(false);
		}
		expect(
			CreateScheduleInputSchema.safeParse({
				cron: "0 4 * * *",
				name: "Nightly",
				steps: [{ type: "backup" }],
			}).success
		).toBe(true);
	});

	test("schedule DTO carries createdBy and a skip reason, both optional", () => {
		const base = {
			createdAt: "2026-01-01T00:00:00.000Z",
			cron: "0 4 * * *",
			enabled: false,
			id: "s1",
			lastRun: {
				finishedAt: "2026-01-01T04:00:00.000Z",
				log: "",
				reason: "creator_lost_permission",
				startedAt: "2026-01-01T04:00:00.000Z",
				status: "skipped",
				trigger: "schedule",
			},
			name: "Nightly",
			nextRunAt: null,
			onlyWhenEmpty: false,
			serverId: "srv",
			steps: [{ type: "backup" }],
			timezone: "UTC",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		expect(ScheduleDtoSchema.safeParse(base).success).toBe(true);
		expect(
			ScheduleDtoSchema.safeParse({
				...base,
				createdBy: { id: "u1", name: "Ada" },
			}).success
		).toBe(true);
		expect(
			ScheduleDtoSchema.safeParse({
				...base,
				lastRun: { ...base.lastRun, reason: "other" },
			}).success
		).toBe(false);
	});
});

describe("api (H7, H8, H9, H12)", () => {
	const summary = {
		action: "deploy",
		attempts: 1,
		createdAt: "2026-01-01T00:00:00.000Z",
		finishedAt: null,
		id: "j1",
		serverId: "srv",
		startedAt: null,
		status: "failed",
	};

	test("job summary has no log; detail adds log and error", () => {
		const parsed = JobSummaryDtoSchema.parse({
			...summary,
			errorClass: "provider_capacity",
			log: "secret",
		});
		expect("log" in parsed).toBe(false);
		expect(
			JobDetailDtoSchema.safeParse({ ...summary, error: null, log: "x" })
				.success
		).toBe(true);
		expect(JobDetailDtoSchema.safeParse(summary).success).toBe(false);
	});

	test("disk WS frame", () => {
		expect(
			ServerSocketMessageSchema.safeParse({
				at: "2026-01-01T00:00:00.000Z",
				level: 95,
				type: "disk",
				usedPct: 95.2,
			}).success
		).toBe(true);
	});

	test("health ready DTO", () => {
		expect(
			HealthReadyDtoSchema.safeParse({
				agents: { connected: 3, unreachable: 0 },
				draining: false,
				mongo: { latencyMs: 2, ok: true },
				ok: true,
				provisioner: {
					lastTickAt: null,
					oldestQueuedAgeSec: null,
					queued: 0,
					running: 0,
				},
				scheduler: { lastTickAt: "2026-01-01T00:00:00.000Z" },
				state: { kind: "local", lastBackupAt: null },
				usage: { pendingOlderThan1h: 0 },
				wakers: { fsn1: 4 },
			}).success
		).toBe(true);
	});

	test("stack env accepts the new optional flags", () => {
		const env = {
			GS_AGENT_TOKEN: "t".repeat(32),
			GS_CONTROL_PLANE_URL: "https://api.example.com",
			GS_GAME_ID: "cs2",
			GS_LOCATION: "fsn1",
			GS_PLAN_ID: "blaze",
			GS_RUNNING: "true",
			GS_SERVER_ID: "srv",
			GS_SLUG: "abc-123",
		};
		expect(GameServerStackEnvSchema.safeParse(env).success).toBe(true);
		expect(
			GameServerStackEnvSchema.safeParse({
				...env,
				GS_ALLOW_SMTP: "1",
				GS_USERNS_REMAP: "0",
			}).success
		).toBe(true);
	});
});

describe("notifications (F1)", () => {
	test("every event has UI info", () => {
		for (const event of NOTIFICATION_EVENTS) {
			expect(NOTIFICATION_EVENT_INFO[event].label.length).toBeGreaterThan(0);
		}
	});

	test("targets are validated per kind", () => {
		expect(
			isValidNotificationTarget(
				"discord",
				"https://discord.com/api/webhooks/123/abc_DEF-1"
			)
		).toBe(true);
		expect(
			isValidNotificationTarget(
				"discord",
				"https://evil.example/api/webhooks/1/a"
			)
		).toBe(false);
		expect(
			isValidNotificationTarget(
				"slack",
				"https://hooks.slack.com/services/T0/B0/xyz"
			)
		).toBe(true);
		expect(isValidNotificationTarget("webhook", "https://example.com/h")).toBe(
			true
		);
		expect(isValidNotificationTarget("webhook", "http://example.com/h")).toBe(
			false
		);
		expect(isValidNotificationTarget("email", "ops@example.com")).toBe(true);
		expect(isValidNotificationTarget("email", "nope")).toBe(false);
	});

	test("channel input: deliverable kinds only, events deduplicated", () => {
		const parsed = NotificationChannelInputSchema.parse({
			events: ["disk.low", "disk.low", "server.crashed"],
			kind: "email",
			target: "ops@example.com",
		});
		expect(parsed.events).toEqual(["disk.low", "server.crashed"]);
		expect(parsed.enabled).toBe(true);
		// v6 (F1): Slack is deliverable.
		expect(
			NotificationChannelInputSchema.safeParse({
				events: ["disk.low"],
				kind: "slack",
				target: "https://hooks.slack.com/services/T0/B0/xyz",
			}).success
		).toBe(true);
		expect(
			NotificationChannelInputSchema.safeParse({
				events: [],
				kind: "email",
				target: "ops@example.com",
			}).success
		).toBe(false);
		expect(
			NotificationChannelInputSchema.safeParse({
				events: ["disk.low"],
				kind: "webhook",
				target: "ftp://example.com",
			}).success
		).toBe(false);
	});

	test("targets are masked", () => {
		expect(
			maskNotificationTarget(
				"discord",
				"https://discord.com/api/webhooks/123/secret"
			)
		).toBe("https://discord.com/••••");
		expect(maskNotificationTarget("email", "ops@example.com")).toBe(
			"o••••@example.com"
		);
	});

	test("webhook signatures round-trip and reject tampering", async () => {
		const secret = "whsec_test";
		const body = JSON.stringify({ event: "disk.low" });
		const t = 1_700_000_000;
		const hex = await computeWebhookSignature(secret, t, body);
		expect(hex).toMatch(HEX_64);
		const header = formatSignatureHeader(t, hex);
		expect(header).toBe(`t=${t},v1=${hex}`);
		expect(parseSignatureHeader(header)).toEqual({
			signatures: [hex],
			timestamp: t,
		});
		expect(
			await verifyWebhookSignature({ body, header, nowSeconds: t + 10, secret })
		).toBe(true);
		expect(
			await verifyWebhookSignature({
				body: `${body} `,
				header,
				nowSeconds: t,
				secret,
			})
		).toBe(false);
		expect(
			await verifyWebhookSignature({
				body,
				header,
				nowSeconds: t,
				secret: "whsec_other",
			})
		).toBe(false);
		expect(
			await verifyWebhookSignature({
				body,
				header,
				nowSeconds: t + 3600,
				secret,
			})
		).toBe(false);
		expect(parseSignatureHeader("garbage")).toBeNull();
		expect(parseSignatureHeader("t=1")).toBeNull();
	});

	test("known HMAC vector", async () => {
		// Web Crypto must match node:crypto for receivers that verify with it.
		expect(await computeWebhookSignature("key", 1, "body")).toBe(
			EXPECTED_VECTOR
		);
	});
});

describe("waker (H15)", () => {
	test("wake requests may carry a username", () => {
		expect(
			WakeRequestSchema.parse({
				gameId: "minecraft-java",
				ip: "203.0.113.7",
				reason: "minecraft_login",
				username: "Steve",
			}).username
		).toBe("Steve");
	});
});

const EXPECTED_VECTOR = createHmac("sha256", "key")
	.update("1.body")
	.digest("hex");
