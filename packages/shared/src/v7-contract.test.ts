import { describe, expect, test } from "bun:test";

import { type GameServerDto, GameServerDtoSchema } from "./api";
import {
	CRASH_CONSOLE_TAIL_LINES,
	CRASH_SIGNATURE_IDS,
	CRASH_SIGNATURES,
	CrashIncidentDtoSchema,
	CrashIncidentsResponseSchema,
	crashCauseSuffix,
	crashReportPathFromLines,
	crashSignatureMatches,
	explainCrashPrompt,
	matchCrashSignatures,
} from "./crashes";
import {
	FILE_SEARCH_DEFAULT_MAX_FILE_BYTES,
	FILE_SEARCH_DEFAULT_RESULTS,
	FILE_SEARCH_MAX_RESULTS,
	FILE_SEARCH_PREVIEW_MAX_CHARS,
	FILE_SEARCH_RPC_TIMEOUT_MS,
	FILE_SEARCH_TIME_BUDGET_MS,
	FileSearchQuerySchema,
	fileNameMatcher,
	isContentSearchSkipped,
	searchPreview,
} from "./file-search";
import {
	FleetAgentDtoSchema,
	HOST_KEY_MISMATCH_CODE,
	HostKeyFingerprintSchema,
} from "./fleet";
import { GAME_LIST, type GameId } from "./games";
import { PLATFORM_METRICS } from "./observability";
import {
	API_ROUTES,
	buildOpenApiDocument,
	toHonoPath,
	V5_ROUTES,
	V6_ROUTES,
	V7_ROUTES,
} from "./openapi";
import { AI_TOOL_PERMISSIONS } from "./permissions";
import {
	AGENT_FEATURES,
	AgentEventSchema,
	RPC_METHOD_FEATURES,
	RpcMethods,
} from "./protocol";
import {
	broadcastCommand,
	SCHEDULE_TEMPLATE_IDS,
	SCHEDULE_TEMPLATES,
	type ScheduleTemplateContext,
	saveWorldCommand,
	scheduleTemplatePermissions,
	scheduleTemplatesFor,
} from "./schedule-templates";
import {
	CreateScheduleInputSchema,
	MAX_SCHEDULE_STEPS,
	MAX_WAIT_SECONDS,
} from "./schedules";
import { WAKER_TOKEN_STALE_HEADER } from "./waker";

// ---------------------------------------------------------------------------
// P1 crash signatures: one real-log fixture per signature (required).
// ---------------------------------------------------------------------------

const CRASH_FIXTURES: Record<string, { game: GameId; lines: string[] }> = {
	"disk-full": {
		game: "minecraft-java",
		lines: [
			"[12:00:01] [Server thread/ERROR]: Failed to save level ./world",
			"java.io.IOException: No space left on device",
		],
	},
	"eula-not-accepted": {
		game: "minecraft-java",
		lines: [
			"[12:00:00] [main/INFO]: Loaded 7 recipes",
			"[12:00:01] [main/INFO]: You need to agree to the EULA in order to run the server. Go to eula.txt for more info.",
		],
	},
	"java-version": {
		game: "minecraft-java",
		lines: [
			'Exception in thread "main" java.lang.UnsupportedClassVersionError: net/minecraft/server/Main has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0',
		],
	},
	"missing-mod-dependency": {
		game: "minecraft-java",
		lines: [
			"[12:00:00] [main/ERROR]: Incompatible mods found!",
			"\t- Mod 'Sodium Extra' (sodium-extra) 0.5.1 requires version 0.5.0 or later of mod 'Sodium' (sodium), which is missing!",
		],
	},
	"mod-load-failure": {
		game: "minecraft-java",
		lines: [
			"org.spongepowered.asm.mixin.transformer.throwables.MixinTransformerError: An unexpected critical error was encountered",
			"Caused by: org.spongepowered.asm.mixin.injection.throwables.InvalidInjectionException: Critical injection failure",
		],
	},
	"out-of-memory": {
		game: "minecraft-java",
		lines: [
			"[12:30:11] [Server thread/ERROR]: Encountered an unexpected exception",
			"java.lang.OutOfMemoryError: Java heap space",
		],
	},
	"port-in-use": {
		game: "minecraft-java",
		lines: [
			"[12:00:02] [Server thread/WARN]: **** FAILED TO BIND TO PORT!",
			"[12:00:02] [Server thread/WARN]: The exception was: java.net.BindException: Address already in use",
		],
	},
	"steam-validation": {
		game: "cs2",
		lines: [
			"Connection to Steam servers successful.",
			"   VAC secure mode is activated.",
			"STEAM validation rejected (invalid GSLT token)",
		],
	},
	"world-corrupted": {
		game: "minecraft-java",
		lines: [
			"[12:00:03] [Server thread/ERROR]: Couldn't load chunk [12, -4]",
			"net.minecraft.ReportedException: Exception reading /data/world/level.dat",
		],
	},
};

function fixtureLines(id: string): string[] {
	const fixture = CRASH_FIXTURES[id];
	if (!fixture) {
		throw new Error(`no crash fixture ${id}`);
	}
	return fixture.lines;
}

describe("v7 crash signatures (P1)", () => {
	test("ids are unique and every signature has a real-log fixture", () => {
		expect(new Set(CRASH_SIGNATURE_IDS).size).toBe(CRASH_SIGNATURES.length);
		expect(Object.keys(CRASH_FIXTURES).sort()).toEqual(
			[...CRASH_SIGNATURE_IDS].sort()
		);
	});

	for (const [id, fixture] of Object.entries(CRASH_FIXTURES)) {
		test(`fixture matches ${id}`, () => {
			expect(matchCrashSignatures(fixture.lines, fixture.game)).toContain(id);
		});
	}

	test("plain startup logs match nothing", () => {
		const lines = [
			"[12:00:00] [Server thread/INFO]: Starting minecraft server version 1.21.4",
			'[12:00:05] [Server thread/INFO]: Done (4.512s)! For help, type "help"',
			"[12:01:00] [Server thread/INFO]: Steve joined the game",
		];
		expect(matchCrashSignatures(lines, "minecraft-java")).toEqual([]);
	});

	test("ANSI colour codes are stripped and a bare 'Killed' line is an OOM kill", () => {
		expect(
			matchCrashSignatures(["\u001b[31mKilled\u001b[0m"], "minecraft-bedrock")
		).toEqual(["out-of-memory"]);
		expect(matchCrashSignatures(["Player was Killed by a zombie"])).toEqual([]);
	});

	test("game filter skips signatures of other games", () => {
		const steam = fixtureLines("steam-validation");
		expect(matchCrashSignatures(steam, "minecraft-java")).toEqual([]);
		expect(matchCrashSignatures(steam, "tf2")).toEqual(["steam-validation"]);
		// No game: every signature is tried.
		expect(matchCrashSignatures(steam)).toEqual(["steam-validation"]);
	});

	test("results follow CRASH_SIGNATURES order", () => {
		const lines = [
			...fixtureLines("port-in-use"),
			...fixtureLines("out-of-memory"),
		];
		expect(matchCrashSignatures(lines, "minecraft-java")).toEqual([
			"out-of-memory",
			"port-in-use",
		]);
	});

	test("crash report path from the console (older agents)", () => {
		expect(
			crashReportPathFromLines([
				"---- Minecraft Crash Report ----",
				"#@!@# Game crashed! Crash report saved to: #@!@# ignored",
				"[12:00:09] [Server thread/ERROR]: This crash report has been saved to: /data/crash-reports/crash-2026-10-25_12.00.09-server.txt",
			])
		).toBe("/data/crash-reports/crash-2026-10-25_12.00.09-server.txt");
		expect(crashReportPathFromLines(["nothing here"])).toBeNull();
	});

	test("matches resolve to DTOs, unknown ids are dropped, suffix and prompt", () => {
		const matches = crashSignatureMatches(["out-of-memory", "gone-id"]);
		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({
			action: "plan",
			title: "Out of memory",
		});
		expect(crashCauseSuffix(["out-of-memory", "disk-full"])).toBe(
			" (likely cause: Out of memory, Disk full)"
		);
		expect(crashCauseSuffix([])).toBe("");
		expect(explainCrashPrompt("inc_1")).toContain("inc_1");
		expect(explainCrashPrompt("inc_1")).toContain("readCrashIncident");
	});

	test("incident DTO bounds the console tail", () => {
		const incident = {
			at: "2026-10-25T12:00:00.000Z",
			consoleTail: ["line"],
			crashReport: null,
			crashReportPath: null,
			id: "inc_1",
			lastAt: "2026-10-25T12:05:00.000Z",
			occurrences: 3,
			serverId: "srv_1",
			signatures: crashSignatureMatches(["out-of-memory"]),
			state: "crash_loop",
		};
		expect(
			CrashIncidentsResponseSchema.safeParse({ incidents: [incident] }).success
		).toBe(true);
		expect(
			CrashIncidentDtoSchema.safeParse({
				...incident,
				consoleTail: Array.from(
					{ length: CRASH_CONSOLE_TAIL_LINES + 1 },
					() => "x"
				),
			}).success
		).toBe(false);
		expect(
			CrashIncidentDtoSchema.safeParse({ ...incident, occurrences: 0 }).success
		).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Protocol (P1 crash-report, P7 fs-search)
// ---------------------------------------------------------------------------

describe("v7 protocol", () => {
	test("new agent features and the fs.search gate", () => {
		expect(AGENT_FEATURES).toContain("crash-report");
		expect(AGENT_FEATURES).toContain("fs-search");
		expect(RPC_METHOD_FEATURES["fs.search"]).toBe("fs-search");
	});

	test("state events carry an optional crash report", () => {
		expect(
			AgentEventSchema.safeParse({ event: "state", state: "crashed" }).success
		).toBe(true);
		const parsed = AgentEventSchema.parse({
			crashReport: {
				excerpt: "---- Minecraft Crash Report ----",
				path: "crash-reports/crash-2026-10-25.txt",
			},
			event: "state",
			state: "crashed",
		});
		expect(parsed).toMatchObject({
			crashReport: { truncated: false },
		});
		expect(
			AgentEventSchema.safeParse({
				crashReport: { excerpt: "x".repeat(64 * 1024 + 1), path: "a" },
				event: "state",
				state: "crashed",
			}).success
		).toBe(false);
	});

	test("fs.search params need a name or content and apply defaults", () => {
		const { params } = RpcMethods["fs.search"];
		expect(params.safeParse({ root: "/" }).success).toBe(false);
		expect(params.parse({ name: "*.yml" })).toEqual({
			caseSensitive: false,
			includeSkipped: false,
			maxFileBytes: FILE_SEARCH_DEFAULT_MAX_FILE_BYTES,
			maxResults: FILE_SEARCH_DEFAULT_RESULTS,
			name: "*.yml",
			root: "/",
		});
		expect(
			params.safeParse({
				content: "x",
				maxResults: FILE_SEARCH_MAX_RESULTS + 1,
			}).success
		).toBe(false);
		expect(
			RpcMethods["fs.search"].result.safeParse({
				matches: [
					{ path: "/server.properties", size: 1200 },
					{
						line: 12,
						path: "/config/essentials.yml",
						preview: "spawn-protection: 16",
						size: 4000,
					},
				],
				scanned: 312,
				truncated: false,
			}).success
		).toBe(true);
		expect(FILE_SEARCH_RPC_TIMEOUT_MS).toBeGreaterThan(
			FILE_SEARCH_TIME_BUDGET_MS
		);
	});
});

// ---------------------------------------------------------------------------
// P7 file search helpers
// ---------------------------------------------------------------------------

describe("v7 file search (P7)", () => {
	test("name matcher: substring without wildcards, anchored glob with them", () => {
		const sub = fileNameMatcher("Essentials");
		expect(sub("essentials.yml")).toBe(true);
		expect(sub("config.yml")).toBe(false);
		const glob = fileNameMatcher("*.yml");
		expect(glob("config.YML")).toBe(true);
		expect(glob("config.yml.bak")).toBe(false);
		expect(fileNameMatcher("level.da?")("level.dat")).toBe(true);
		// Regex specials are literal.
		expect(fileNameMatcher("a+(b)*")("a+(b)c")).toBe(true);
		expect(fileNameMatcher("a+(b)*")("aab")).toBe(false);
	});

	test("name matcher: globs match in linear time (no regex backtracking)", () => {
		const evil = fileNameMatcher(`${"*a".repeat(12)}*b`);
		const started = performance.now();
		expect(evil("a".repeat(255))).toBe(false);
		expect(evil(`${"a".repeat(254)}b`)).toBe(true);
		expect(performance.now() - started).toBeLessThan(50);
		// Runs of `*` behave like one `*`.
		expect(fileNameMatcher("**.yml")("config.yml")).toBe(true);
		expect(fileNameMatcher("a**b")("ab")).toBe(true);
		expect(fileNameMatcher("a**b")("axyzb")).toBe(true);
		expect(fileNameMatcher("a**b")("axyzc")).toBe(false);
		expect(fileNameMatcher("*")("")).toBe(true);
		expect(fileNameMatcher("?")("")).toBe(false);
		expect(fileNameMatcher("*a?")("xxab")).toBe(true);
	});

	test("binary-ish extensions are skipped for content", () => {
		expect(isContentSearchSkipped("fabric-api.JAR")).toBe(true);
		expect(isContentSearchSkipped("r.0.0.mca")).toBe(true);
		expect(isContentSearchSkipped("server.properties")).toBe(false);
	});

	test("preview is bounded and centred on the hit", () => {
		expect(searchPreview("  spawn-protection=16  ", "spawn")).toBe(
			"spawn-protection=16"
		);
		const long = `${"a".repeat(500)}NEEDLE${"b".repeat(500)}`;
		const preview = searchPreview(long, "needle");
		expect(preview.length).toBeLessThanOrEqual(FILE_SEARCH_PREVIEW_MAX_CHARS);
		expect(preview).toContain("NEEDLE");
		expect(preview.startsWith("…")).toBe(true);
		expect(preview.endsWith("…")).toBe(true);
	});

	test("HTTP query coerces the limit and the case flag", () => {
		expect(
			FileSearchQuerySchema.parse({
				caseSensitive: "true",
				content: "motd",
				limit: "50",
			})
		).toEqual({ caseSensitive: true, content: "motd", limit: 50, root: "/" });
		expect(FileSearchQuerySchema.safeParse({}).success).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// P2 schedule templates
// ---------------------------------------------------------------------------

function ctx(
	overrides: Partial<ScheduleTemplateContext> = {}
): ScheduleTemplateContext {
	return {
		backupSlots: true,
		gameId: "minecraft-java",
		offsiteBackups: true,
		timezone: "Europe/Berlin",
		trial: false,
		...overrides,
	};
}

describe("v7 schedule templates (P2)", () => {
	test("ids are the declared list", () => {
		expect(SCHEDULE_TEMPLATES.map((template) => template.id)).toEqual([
			...SCHEDULE_TEMPLATE_IDS,
		]);
	});

	test("every template of every game parses as a create input", () => {
		for (const game of GAME_LIST) {
			for (const template of scheduleTemplatesFor(ctx({ gameId: game.id }))) {
				for (const draft of template.schedules(ctx({ gameId: game.id }))) {
					const parsed = CreateScheduleInputSchema.safeParse(draft);
					expect(parsed.success).toBe(true);
					expect(draft.steps.length).toBeLessThanOrEqual(MAX_SCHEDULE_STEPS);
					for (const step of draft.steps) {
						if (step.type === "wait") {
							expect(step.seconds).toBeLessThanOrEqual(MAX_WAIT_SECONDS);
						}
					}
					expect(draft.timezone).toBe("Europe/Berlin");
				}
			}
		}
	});

	test("restart warnings count down 15/5/1 minutes before restarting", () => {
		const template = SCHEDULE_TEMPLATES.find(
			(entry) => entry.id === "daily-restart-warnings"
		);
		const [draft] = template?.schedules(ctx()) ?? [];
		const waits = (draft?.steps ?? [])
			.filter((step) => step.type === "wait")
			.map((step) => (step.type === "wait" ? step.seconds : 0));
		expect(waits).toEqual([600, 240, 60, 5]);
		expect(draft?.steps.at(-1)).toEqual({ action: "restart", type: "power" });
		expect(draft?.steps[0]).toEqual({
			command: "say Server restarting in 15 minutes",
			type: "command",
		});
		// Source games have no save command, so no save step.
		const [cs2] = template?.schedules(ctx({ gameId: "cs2" })) ?? [];
		expect(
			cs2?.steps.some(
				(step) => step.type === "command" && step.command === "save-all"
			)
		).toBe(false);
	});

	test("game filter, trial filter and offsite flag", () => {
		const ids = (c: ScheduleTemplateContext) =>
			scheduleTemplatesFor(c).map((template) => template.id);
		expect(ids(ctx())).toContain("save-world");
		expect(ids(ctx({ gameId: "tf2" }))).not.toContain("save-world");
		expect(ids(ctx({ trial: true }))).not.toContain("sleep-overnight");
		const nightly = SCHEDULE_TEMPLATES.find(
			(entry) => entry.id === "nightly-backup"
		);
		const offsiteOf = (c: ScheduleTemplateContext) => {
			const step = nightly?.schedules(c)[0]?.steps[0];
			return step?.type === "backup" ? step.offsite : undefined;
		};
		expect(offsiteOf(ctx())).toBe(true);
		expect(offsiteOf(ctx({ backupSlots: false }))).toBe(false);
		expect(offsiteOf(ctx({ offsiteBackups: false }))).toBe(false);
	});

	test("sleep overnight is two schedules: hibernate when empty, then wake", () => {
		const sleep = SCHEDULE_TEMPLATES.find(
			(entry) => entry.id === "sleep-overnight"
		);
		const drafts = sleep?.schedules(ctx()) ?? [];
		expect(drafts.map((draft) => [draft.cron, draft.onlyWhenEmpty])).toEqual([
			["0 2 * * *", true],
			["0 16 * * *", false],
		]);
	});

	test("required permissions include schedules plus every step's permission", () => {
		const weekly = SCHEDULE_TEMPLATES.find(
			(entry) => entry.id === "weekly-backup-restart"
		);
		expect(
			weekly ? scheduleTemplatePermissions(weekly, ctx()).sort() : []
		).toEqual(["backups", "console.write", "power", "schedules"]);
	});

	test("command helpers", () => {
		expect(broadcastCommand("minecraft-bedrock", "hi")).toBe("say hi");
		expect(saveWorldCommand("minecraft-java")).toBe("save-all");
		expect(saveWorldCommand("cs2")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// DTOs, routes and the rest of the contract
// ---------------------------------------------------------------------------

function serverDto(overrides: Partial<GameServerDto> = {}): unknown {
	return {
		agentConnected: false,
		autoHibernate: { enabled: true, idleMinutes: 15 },
		billing: {
			currentPeriodEnd: null,
			mode: "subscription",
			subscriptionId: null,
		},
		connectAddress: null,
		createdAt: "2026-10-24T00:00:00.000Z",
		gameId: "minecraft-java",
		hostname: null,
		id: "srv_1",
		ipv4: null,
		ipv6: null,
		lastSeenAt: null,
		location: "nbg1",
		name: "SMP",
		planId: "spark",
		powerState: null,
		slug: "mc-abc123",
		status: "active",
		statusMessage: null,
		updatedAt: "2026-10-24T00:00:00.000Z",
		variables: {},
		...overrides,
	};
}

describe("v7 DTOs and routes", () => {
	test("GameServerDto.lastCrash is optional and nullable", () => {
		expect(GameServerDtoSchema.safeParse(serverDto()).success).toBe(true);
		expect(
			GameServerDtoSchema.safeParse(serverDto({ lastCrash: null })).success
		).toBe(true);
		expect(
			GameServerDtoSchema.safeParse(
				serverDto({
					lastCrash: {
						action: "plan",
						at: "2026-10-25T12:00:00.000Z",
						id: "inc_1",
						lastAt: "2026-10-25T12:00:00.000Z",
						state: "crashed",
						titles: ["Out of memory"],
					},
				})
			).success
		).toBe(true);
	});

	test("V7_ROUTES are mounted in API_ROUTES, server-scoped, permission-gated and documented", () => {
		const keys = API_ROUTES.map((route) => `${route.method} ${route.path}`);
		const v5v6 = new Set(
			[...V5_ROUTES, ...V6_ROUTES].map(
				(route) => `${route.method} ${route.path}`
			)
		);
		for (const route of V7_ROUTES) {
			const key = `${route.method} ${route.path}`;
			expect(route.since).toBe("v7");
			expect(keys.filter((entry) => entry === key)).toHaveLength(1);
			expect(v5v6.has(key)).toBe(false);
			expect(route.access).toBeDefined();
			expect(toHonoPath(route.path)).toStartWith("/api/servers/:id/");
		}
		expect(API_ROUTES.slice(-V7_ROUTES.length)).toEqual([...V7_ROUTES]);
		expect(V7_ROUTES.map((route) => [route.path, route.access])).toEqual([
			["/api/servers/{id}/crashes", "console.read"],
			["/api/servers/{id}/files/search", "files.read"],
		]);
		const doc = buildOpenApiDocument(API_ROUTES, {
			serverUrl: "https://api.example.com",
			version: "test",
		}) as {
			paths: Partial<Record<string, { get?: { parameters?: unknown[] } }>>;
		};
		const search = doc.paths["/api/servers/{id}/files/search"]?.get;
		expect(search?.parameters?.length).toBeGreaterThanOrEqual(4);
	});

	test("AI tools for crashes and file search", () => {
		expect(AI_TOOL_PERMISSIONS.readCrashIncident).toBe("console.read");
		expect(AI_TOOL_PERMISSIONS.searchFiles).toBe("files.read");
	});

	test("host key fingerprint format (L5)", () => {
		const fingerprint = `SHA256:${"A".repeat(42)}0`;
		expect(HostKeyFingerprintSchema.safeParse(fingerprint).success).toBe(true);
		expect(HostKeyFingerprintSchema.safeParse(`${fingerprint}=`).success).toBe(
			false
		);
		expect(HostKeyFingerprintSchema.safeParse("MD5:aa:bb").success).toBe(false);
		expect(HOST_KEY_MISMATCH_CODE).toBe("host_key_mismatch");
		const row = {
			agent: null,
			agentConnected: false,
			gameId: "cs2",
			lastSeenAt: null,
			location: "fsn1",
			name: "x",
			outdated: false,
			ownerEmail: null,
			planId: "spark",
			serverId: "srv_1",
			slug: "cs-1",
			status: "active",
		};
		expect(FleetAgentDtoSchema.safeParse(row).success).toBe(true);
		expect(
			FleetAgentDtoSchema.safeParse({ ...row, hostKeyFingerprint: fingerprint })
				.success
		).toBe(true);
	});

	test("waker token rotation (L3b)", () => {
		expect(WAKER_TOKEN_STALE_HEADER).toBe("x-waker-token-stale");
		expect(PLATFORM_METRICS.alchemy_waker_auth_previous_total).toEqual({
			help: expect.any(String),
			labels: ["location"],
			type: "counter",
		});
	});
});
