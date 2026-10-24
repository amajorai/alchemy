import { describe, expect, test } from "bun:test";

import {
	CatalogFeaturesSchema,
	CreateServerInputSchema,
	GameServerDtoSchema,
	GameServerStackEnvSchema,
	JobSummaryDtoSchema,
	ServerSocketMessageSchema,
	UpdateServerInputSchema,
} from "./api";
import {
	API_KEY_PREFIX,
	ApiKeyScopeSchema,
	apiKeyAccess,
	apiKeyHasAccountScope,
	isApiKeyToken,
} from "./api-keys";
import {
	BackupRecordDtoSchema,
	backupObjectKey,
	bucketHost,
	DEFAULT_UPLOAD_PART_BYTES,
	isAllowedBackupUrl,
	MAX_UPLOAD_PARTS,
	objectUrl,
	parseBackupS3Config,
	partRange,
	planMultipartParts,
	S3_MIN_PART_BYTES,
} from "./backups-offsite";
import {
	CustomDomainHostSchema,
	isInsideZone,
	isReservedSubdomain,
	SubdomainSchema,
	srvRecordLabel,
	srvRecordValue,
	txtRecordsMatch,
	verificationRecordName,
	verificationRecordValue,
} from "./domains";
import { parseAdminEmails, planRolloutBatches } from "./fleet";
import { GAMES, resolveGameEnv } from "./games";
import {
	MetricsQuerySchema,
	memoryPressureMinutes,
	suggestQuietWindow,
} from "./metrics";
import {
	InstallModpackInputSchema,
	MODPACK_VARIABLE_KEYS,
	modpackVariables,
} from "./modpacks";
import {
	InstallModInputSchema,
	isAllowedModDownloadUrl,
	ModSearchQuerySchema,
	pluginSourcesFor,
} from "./mods";
import { NOTIFICATION_EVENT_INFO, NOTIFICATION_EVENTS } from "./notifications";
import {
	API_ROUTES,
	buildOpenApiDocument,
	pathParams,
	toHonoPath,
} from "./openapi";
import { OWNER_ACCESS, PERMISSIONS } from "./permissions";
import {
	gameMemoryMb,
	PLAN_LIST,
	PLANS,
	planSupportsGame,
	serverLimits,
	TRIAL,
	trialSupportsGame,
} from "./plans";
import {
	EXTRA_PORT_PRESETS,
	formatExtraPortsEnv,
	parseExtraPortsEnv,
	validateExtraPorts,
} from "./ports";
import {
	AGENT_FEATURES,
	AgentEventSchema,
	AgentRequestMethods,
	AgentToControlMessageSchema,
	ControlToAgentMessageSchema,
	GameRuntimeConfigSchema,
	hasControlFeature,
	RPC_METHOD_FEATURES,
	RpcMethods,
} from "./protocol";
import { badgeText, escapeXml } from "./public-status";
import { ScheduleStepSchema } from "./schedules";
import {
	formatSftpUsername,
	parseSftpUsername,
	SFTP_PORT,
	SftpAuthResultSchema,
} from "./sftp";
import {
	compareMinecraftVersions,
	isDowngrade,
	isSupportedMinecraftVersion,
	neoforgeMinecraftVersion,
} from "./versions";
import { WAKER_TEXT, WakeResponseSchema, WakerAssignmentSchema } from "./waker";
import {
	isValidWorldName,
	WorldImportParamsSchema,
	WorldsResponseSchema,
} from "./worlds";

const HELLO_V3 = {
	agentVersion: "0.1.0",
	features: ["players", "disk-events"],
	hostname: "gs-abc",
	protocolVersion: 1,
	publicIpv4: "203.0.113.7",
	publicIpv6: null,
	serverId: "6650c0ffee0000000000abcd",
	state: "running",
	type: "hello",
} as const;

const CONFIG = {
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

const S3_ENV = {
	BACKUP_S3_ACCESS_KEY_ID: "AKIA",
	BACKUP_S3_BUCKET: "game-backups",
	BACKUP_S3_ENDPOINT: "https://fsn1.your-objectstorage.com/",
	BACKUP_S3_SECRET_ACCESS_KEY: "secret",
};

const MIB = 1024 * 1024;

describe("protocol v4: negotiation and new frames", () => {
	test("v4 features exist and v3 hellos still parse", () => {
		for (const feature of [
			"offsite-backups",
			"worlds",
			"sftp",
			"agent-health",
			"agent-requests",
		] as const) {
			expect(AGENT_FEATURES).toContain(feature);
		}
		expect(AgentToControlMessageSchema.safeParse(HELLO_V3).success).toBe(true);
		const v4 = AgentToControlMessageSchema.parse({
			...HELLO_V3,
			buildId: "ab12cd34ef56",
			egress: "active",
		});
		expect(v4.type === "hello" && v4.buildId).toBe("ab12cd34ef56");
		expect(
			AgentToControlMessageSchema.safeParse({ ...HELLO_V3, egress: "maybe" })
				.success
		).toBe(false);
	});

	test("welcome carries control features; absent means none", () => {
		const old = ControlToAgentMessageSchema.parse({
			config: CONFIG,
			protocolVersion: 1,
			type: "welcome",
		});
		expect(
			old.type === "welcome" &&
				hasControlFeature(old.controlFeatures, "agent-requests")
		).toBe(false);
		const next = ControlToAgentMessageSchema.parse({
			config: CONFIG,
			controlFeatures: ["agent-requests"],
			protocolVersion: 1,
			type: "welcome",
		});
		expect(
			next.type === "welcome" &&
				hasControlFeature(next.controlFeatures, "agent-requests")
		).toBe(true);
	});

	test("agent requests and control responses round-trip", () => {
		expect(
			AgentToControlMessageSchema.safeParse({
				id: "r1",
				method: "sftp.auth",
				params: { password: "x", remoteIp: "198.51.100.4", username: "u" },
				type: "request",
			}).success
		).toBe(true);
		expect(
			ControlToAgentMessageSchema.safeParse({
				id: "r1",
				ok: true,
				result: { ok: false, reason: "invalid_credentials" },
				type: "response",
			}).success
		).toBe(true);
		const auth = AgentRequestMethods["sftp.auth"].result.parse({
			maxSessionSeconds: 3600,
			ok: true,
			permissions: { read: true, write: false },
			userId: "user-1",
		});
		expect(auth.ok).toBe(true);
	});

	test("health events validate egress and sftp", () => {
		expect(
			AgentEventSchema.safeParse({
				egress: "missing",
				event: "health",
				sftp: {
					hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
					listening: true,
					port: SFTP_PORT,
					sessions: 0,
				},
			}).success
		).toBe(true);
		expect(
			AgentEventSchema.safeParse({
				egress: "active",
				event: "health",
				sftp: {
					hostKeyFingerprint: "md5:aa",
					listening: true,
					port: 1,
					sessions: 0,
				},
			}).success
		).toBe(false);
	});

	test("every feature-gated method exists and maps to a known feature", () => {
		for (const [method, feature] of Object.entries(RPC_METHOD_FEATURES)) {
			expect(Object.hasOwn(RpcMethods, method)).toBe(true);
			expect(AGENT_FEATURES).toContain(feature);
		}
	});

	test("runtime config: sftp is optional and old configs still parse", () => {
		expect(GameRuntimeConfigSchema.parse(CONFIG).sftp).toBeUndefined();
		const parsed = GameRuntimeConfigSchema.parse({
			...CONFIG,
			ports: [{ name: "Geyser (Bedrock)", port: 19_132, protocol: "udp" }],
			sftp: { enabled: true },
		});
		expect(parsed.sftp).toEqual({ enabled: true, port: SFTP_PORT });
		expect(parsed.ports[0]?.public).toBe(true);
	});

	test("backup.upload params are bounded", () => {
		const { params } = RpcMethods["backup.upload"];
		const part = { partNumber: 1, url: "https://b.example.com/k?partNumber=1" };
		expect(
			params.safeParse({ id: "b1", partSizeBytes: 64 * MIB, parts: [part] })
				.success
		).toBe(true);
		expect(
			params.safeParse({ id: "b1", partSizeBytes: MIB, parts: [part] }).success
		).toBe(false);
		expect(
			params.safeParse({
				id: "b1",
				partSizeBytes: 64 * MIB,
				parts: Array.from({ length: 101 }, (_, i) => ({
					...part,
					partNumber: i + 1,
				})),
			}).success
		).toBe(false);
	});
});

describe("offsite backups", () => {
	test("config is null when unset, throws when partial", () => {
		expect(parseBackupS3Config({})).toBeNull();
		expect(parseBackupS3Config({ BACKUP_S3_BUCKET: "  " })).toBeNull();
		expect(() =>
			parseBackupS3Config({ BACKUP_S3_BUCKET: "game-backups" })
		).toThrow("BACKUP_S3_ENDPOINT");
		expect(() =>
			parseBackupS3Config({ ...S3_ENV, BACKUP_S3_BUCKET: "Bad_Bucket" })
		).toThrow("Invalid BACKUP_S3_BUCKET");
		const config = parseBackupS3Config(S3_ENV);
		expect(config).toMatchObject({
			endpoint: "https://fsn1.your-objectstorage.com",
			forcePathStyle: false,
			prefix: "game-backups/",
			region: "auto",
		});
	});

	test("object URLs and the fetch allowlist (virtual-hosted and path-style)", () => {
		const hosted = parseBackupS3Config(S3_ENV);
		const path = parseBackupS3Config({
			...S3_ENV,
			BACKUP_S3_ENDPOINT: "http://127.0.0.1:9000",
			BACKUP_S3_FORCE_PATH_STYLE: "1",
			BACKUP_S3_PREFIX: "dev",
		});
		if (!(hosted && path)) {
			throw new Error("expected configs");
		}
		const key = backupObjectKey(hosted, "srv1", "b 1");
		expect(key).toBe("game-backups/srv1/b 1.tar.gz");
		expect(bucketHost(hosted)).toBe("game-backups.fsn1.your-objectstorage.com");
		expect(objectUrl(hosted, key)).toBe(
			"https://game-backups.fsn1.your-objectstorage.com/game-backups/srv1/b%201.tar.gz"
		);
		expect(objectUrl(path, backupObjectKey(path, "s", "b"))).toBe(
			"http://127.0.0.1:9000/game-backups/dev/s/b.tar.gz"
		);
		expect(
			isAllowedBackupUrl(`${objectUrl(hosted, key)}?X-Amz-Signature=a`, hosted)
		).toBe(true);
		expect(isAllowedBackupUrl("https://evil.example.com/x", hosted)).toBe(
			false
		);
		expect(
			isAllowedBackupUrl(
				"https://u:p@game-backups.fsn1.your-objectstorage.com/x",
				hosted
			)
		).toBe(false);
		expect(
			isAllowedBackupUrl(
				"http://game-backups.fsn1.your-objectstorage.com/x",
				hosted
			)
		).toBe(false);
		expect(isAllowedBackupUrl("http://127.0.0.1:9000/other/x", path)).toBe(
			false
		);
		expect(
			isAllowedBackupUrl("http://127.0.0.1:9000/game-backups/x", path)
		).toBe(true);
	});

	test("multipart plans stay within S3 and our part limits", () => {
		expect(planMultipartParts(0)).toEqual({
			partCount: 1,
			partSizeBytes: DEFAULT_UPLOAD_PART_BYTES,
		});
		expect(planMultipartParts(100 * MIB).partCount).toBe(2);
		const huge = 200 * 1024 * MIB;
		const plan = planMultipartParts(huge);
		expect(plan.partCount).toBeLessThanOrEqual(MAX_UPLOAD_PARTS);
		expect(plan.partSizeBytes % MIB).toBe(0);
		expect(plan.partSizeBytes).toBeGreaterThanOrEqual(S3_MIN_PART_BYTES);
		expect(partRange(plan.partCount, plan, huge).end).toBe(huge);
		expect(partRange(2, plan, huge).start).toBe(plan.partSizeBytes);
		expect(() => planMultipartParts(-1)).toThrow();
		expect(() => planMultipartParts(10 * 1024 ** 4)).toThrow("too large");
	});

	test("records and the backupRecord WS frame parse", () => {
		const record = BackupRecordDtoSchema.parse({
			createdAt: "2026-10-24T00:00:00.000Z",
			createdBy: null,
			error: null,
			id: "b1",
			localVerifiedAt: null,
			location: "both",
			name: "Nightly",
			remote: { expiresAt: null, uploadedAt: "2026-10-24T00:05:00.000Z" },
			scheduleId: null,
			sha256: null,
			sizeBytes: 10,
			status: "ready",
		});
		const frame = ServerSocketMessageSchema.parse({
			record,
			type: "backupRecord",
		});
		expect(frame.type === "backupRecord" && frame.deleted).toBe(false);
	});

	test("schedule backup steps accept offsite", () => {
		expect(
			ScheduleStepSchema.parse({ keepLast: 3, offsite: true, type: "backup" })
		).toMatchObject({ offsite: true });
	});
});

describe("api keys", () => {
	const scope = (input: unknown) => ApiKeyScopeSchema.parse(input);
	const member = {
		permissions: ["console.read", "files.read"] as const,
		role: "member" as const,
	};

	test("prefix detection", () => {
		expect(isApiKeyToken(`${API_KEY_PREFIX}abc`)).toBe(true);
		expect(isApiKeyToken("session-token")).toBe(false);
	});

	test("scope intersects with live access and never exceeds it", () => {
		const key = scope({
			permissions: ["files.write", "files.read", "console.read"],
			serverIds: ["s1"],
		});
		expect(
			apiKeyAccess(
				{ ...member, permissions: [...member.permissions] },
				key,
				"s1"
			)
		).toEqual({
			permissions: ["console.read", "files.read"],
			role: "member",
		});
		expect(apiKeyAccess(OWNER_ACCESS, key, "s2")).toBeNull();
		expect(apiKeyAccess(null, key, "s1")).toBeNull();
	});

	test("account actions need a session or an all-server owner key", () => {
		expect(apiKeyHasAccountScope(null)).toBe(true);
		expect(apiKeyHasAccountScope(undefined)).toBe(true);
		expect(apiKeyHasAccountScope({ ownerKey: true, serverIds: "*" })).toBe(
			true
		);
		expect(apiKeyHasAccountScope({ ownerKey: false, serverIds: "*" })).toBe(
			false
		);
		expect(apiKeyHasAccountScope({ ownerKey: true, serverIds: ["s1"] })).toBe(
			false
		);
	});

	test("owner-only permissions need an owner key on an owned server", () => {
		const plain = scope({ permissions: ["billing", "power"], serverIds: "*" });
		expect(apiKeyAccess(OWNER_ACCESS, plain, "s1")).toEqual({
			permissions: ["power"],
			role: "member",
		});
		const ownerKey = scope({
			ownerKey: true,
			permissions: ["billing", "power"],
			serverIds: "*",
		});
		expect(apiKeyAccess(OWNER_ACCESS, ownerKey, "s1")?.permissions).toEqual([
			"power",
			"billing",
		]);
		const full = scope({
			ownerKey: true,
			permissions: [...PERMISSIONS],
			serverIds: "*",
		});
		expect(apiKeyAccess(OWNER_ACCESS, full, "s1")).toBe(OWNER_ACCESS);
		expect(
			apiKeyAccess({ permissions: ["power"], role: "member" }, full, "s1")
		).toEqual({ permissions: ["power"], role: "member" });
	});
});

describe("domains", () => {
	test("subdomain rules", () => {
		expect(SubdomainSchema.parse(" MyServer ")).toBe("myserver");
		for (const bad of [
			"ab",
			"-abc",
			"abc-",
			"a--b",
			"www",
			"mc-abc12345",
			"a".repeat(33),
			"a_b",
		]) {
			expect(SubdomainSchema.safeParse(bad).success).toBe(false);
		}
		expect(isReservedSubdomain("API")).toBe(true);
		expect(isReservedSubdomain("castle")).toBe(false);
	});

	test("SRV only for Minecraft Java", () => {
		expect(srvRecordLabel("minecraft-java", "castle")).toBe(
			"_minecraft._tcp.castle"
		);
		expect(srvRecordLabel("cs2", "castle")).toBeNull();
		expect(srvRecordValue(25_565, "castle.play.example.com")).toBe(
			"0 5 25565 castle.play.example.com."
		);
	});

	test("custom domain verification helpers", () => {
		expect(CustomDomainHostSchema.parse("Play.Example.com.")).toBe(
			"play.example.com"
		);
		expect(CustomDomainHostSchema.safeParse("localhost").success).toBe(false);
		expect(verificationRecordName("play.example.com")).toBe(
			"_alchemy-verify.play.example.com"
		);
		expect(txtRecordsMatch([["alchemy-verify=", "tok"]], "tok")).toBe(true);
		expect(txtRecordsMatch([[verificationRecordValue("other")]], "tok")).toBe(
			false
		);
		expect(isInsideZone("a.play.example.com", "play.example.com.")).toBe(true);
		expect(isInsideZone("play.example.org", "play.example.com")).toBe(false);
	});
});

describe("extra ports", () => {
	const java = GAMES["minecraft-java"];

	test("presets, ranges, reserved ports and conflicts", () => {
		const ok = validateExtraPorts(java, [
			{ preset: "geyser" },
			{ label: "Dynmap", port: 8123, protocol: "tcp" },
		]);
		expect(ok.ok && ok.ports.map((p) => p.port)).toEqual([19_132, 8123]);
		const results = [
			validateExtraPorts(java, [{ label: "x", port: 25_565, protocol: "tcp" }]),
			validateExtraPorts(java, [{ label: "x", port: 25_575, protocol: "udp" }]),
			validateExtraPorts(java, [
				{ label: "x", port: SFTP_PORT, protocol: "tcp" },
			]),
			validateExtraPorts(java, [{ label: "x", port: 40_000, protocol: "tcp" }]),
			validateExtraPorts(java, [{ preset: "bluemap" }, { preset: "bluemap" }]),
			validateExtraPorts(GAMES.cs2, [{ preset: "geyser" }]),
			validateExtraPorts(
				java,
				Array.from({ length: 6 }, (_, i) => ({
					label: "x",
					port: 9000 + i,
					protocol: "tcp" as const,
				}))
			),
		];
		expect(results.map((r) => (r.ok ? "ok" : r.code))).toEqual([
			"conflict",
			"conflict",
			"reserved",
			"out_of_range",
			"conflict",
			"preset_unsupported",
			"too_many",
		]);
	});

	test("GS_EXTRA_PORTS round-trips and validates in the stack env", () => {
		const env = formatExtraPortsEnv([
			{ port: 8100, protocol: "tcp" },
			{ port: 19_132, protocol: "udp" },
			{ port: 8100, protocol: "tcp" },
		]);
		expect(env).toBe("8100/tcp,19132/udp");
		expect(parseExtraPortsEnv(env)).toEqual([
			{ port: 8100, protocol: "tcp" },
			{ port: 19_132, protocol: "udp" },
		]);
		expect(parseExtraPortsEnv("")).toEqual([]);
		expect(() => parseExtraPortsEnv("80/icmp")).toThrow();
		const base = {
			GS_AGENT_TOKEN: "t".repeat(32),
			GS_CONTROL_PLANE_URL: "https://api.example.com",
			GS_GAME_ID: "minecraft-java",
			GS_LOCATION: "fsn1",
			GS_PLAN_ID: "ember",
			GS_RUNNING: "true",
			GS_SERVER_ID: "s1",
			GS_SLUG: "mc-abc123",
		};
		expect(
			GameServerStackEnvSchema.safeParse({
				...base,
				GS_EXTRA_PORTS: env,
				GS_HOSTNAME_LABEL: "castle",
				GS_SFTP_ENABLED: "1",
			}).success
		).toBe(true);
		expect(
			GameServerStackEnvSchema.safeParse({ ...base, GS_EXTRA_PORTS: "" })
				.success
		).toBe(true);
		expect(
			GameServerStackEnvSchema.safeParse({ ...base, GS_EXTRA_PORTS: "x" })
				.success
		).toBe(false);
		expect(
			GameServerStackEnvSchema.safeParse({ ...base, GS_HOSTNAME_LABEL: "www" })
				.success
		).toBe(false);
		expect(Object.keys(EXTRA_PORT_PRESETS)).toEqual([
			"bluemap",
			"geyser",
			"simple-voice-chat",
		]);
	});
});

describe("versions", () => {
	test("numeric comparison across the 2026 version scheme", () => {
		expect(compareMinecraftVersions("26.3", "1.21.11")).toBe(1);
		expect(compareMinecraftVersions("1.21.4", "1.21.10")).toBe(-1);
		expect(compareMinecraftVersions("26.3-rc-1", "26.3")).toBe(-1);
		expect(compareMinecraftVersions("26.3-rc-2", "26.3-rc-10")).toBe(-1);
		expect(compareMinecraftVersions("1.21", "1.21.0")).toBe(0);
		expect(compareMinecraftVersions("24w14a", "26.3")).toBe(0);
		expect(isDowngrade("26.3", "26.2")).toBe(true);
		expect(isDowngrade(null, "1.18")).toBe(false);
		expect(isSupportedMinecraftVersion("1.16.5")).toBe(false);
		expect(isSupportedMinecraftVersion("26.1")).toBe(true);
	});

	test("NeoForge version -> Minecraft version", () => {
		expect(neoforgeMinecraftVersion("21.1.248")).toBe("1.21.1");
		expect(neoforgeMinecraftVersion("21.0.5-beta")).toBe("1.21");
		expect(neoforgeMinecraftVersion("26.3.0.97")).toBe("26.3");
		expect(neoforgeMinecraftVersion("26.1.2.4")).toBe("26.1.2");
		expect(neoforgeMinecraftVersion("garbage")).toBeNull();
	});
});

describe("modpacks and plugin sources", () => {
	test("modpack variables set one source and clear the others", () => {
		const vars = modpackVariables({
			packId: "126",
			source: "ftb",
			versionId: null,
		});
		expect(vars).toMatchObject({
			FTB_MODPACK_ID: "126",
			MODRINTH_MODPACK: "",
			TYPE: "FTBA",
		});
		expect(Object.keys(vars).sort()).toEqual(
			[...MODPACK_VARIABLE_KEYS, "TYPE"].sort()
		);
		expect(
			modpackVariables({
				packId: "all-the-mods-10",
				source: "curseforge",
				versionId: "123",
			})
		).toMatchObject({
			CF_FILE_ID: "123",
			CF_SLUG: "all-the-mods-10",
			TYPE: "AUTO_CURSEFORGE",
		});
		expect(
			InstallModpackInputSchema.safeParse({ packId: "abc", source: "ftb" })
				.success
		).toBe(false);
	});

	test("the catalog declares every modpack and world variable without changing default env", () => {
		const java = GAMES["minecraft-java"];
		const keys = java.variables.map((v) => v.key);
		for (const key of [...MODPACK_VARIABLE_KEYS, "LEVEL"]) {
			expect(keys).toContain(key);
		}
		expect(java.variables.find((v) => v.key === "TYPE")?.options).toEqual(
			expect.arrayContaining(["AUTO_CURSEFORGE", "FTBA"])
		);
		const env = resolveGameEnv(java, {}, { memoryMb: 2048 });
		for (const key of [...MODPACK_VARIABLE_KEYS, "LEVEL"]) {
			expect(env[key]).toBeUndefined();
		}
		expect(
			resolveGameEnv(GAMES["minecraft-bedrock"], {}, { memoryMb: 1024 })
				.LEVEL_NAME
		).toBeUndefined();
	});

	test("download allowlists per source", () => {
		expect(isAllowedModDownloadUrl("https://cdn.modrinth.com/data/x.jar")).toBe(
			true
		);
		expect(isAllowedModDownloadUrl("https://hangarcdn.papermc.io/p.jar")).toBe(
			false
		);
		expect(
			isAllowedModDownloadUrl("https://hangarcdn.papermc.io/p.jar", "hangar")
		).toBe(true);
		expect(
			isAllowedModDownloadUrl(
				"https://cdn.spiget.org/file/spiget-resources/1.jar",
				"spiget"
			)
		).toBe(true);
		expect(
			isAllowedModDownloadUrl(
				"https://api.spiget.org/v2/resources/1/download",
				"spiget"
			)
		).toBe(false);
		expect(ModSearchQuerySchema.parse({}).source).toBe("modrinth");
		expect(
			InstallModInputSchema.parse({ projectId: "EngineHub/WorldEdit" }).source
		).toBe("modrinth");
		expect(pluginSourcesFor({ kind: "mod" })).toEqual(["modrinth"]);
		expect(pluginSourcesFor({ kind: "plugin" })).toContain("spiget");
	});
});

describe("worlds and sftp", () => {
	test("world names", () => {
		expect(isValidWorldName("world")).toBe(true);
		expect(isValidWorldName("Bedrock level")).toBe(true);
		for (const bad of ["../x", ".hidden", "a/b", "a..b", " x", ""]) {
			expect(isValidWorldName(bad)).toBe(false);
		}
		expect(
			WorldImportParamsSchema.parse({ name: "w2", path: "uploads/w.zip" })
				.activate
		).toBe(false);
		expect(
			WorldsResponseSchema.safeParse({
				active: "world",
				layout: "java-split",
				worlds: [],
			}).success
		).toBe(true);
	});

	test("sftp usernames", () => {
		const username = formatSftpUsername("k7m2x9qa", "mc-ab12cd34");
		expect(parseSftpUsername(username)).toEqual({
			sftpId: "k7m2x9qa",
			slug: "mc-ab12cd34",
		});
		expect(parseSftpUsername("k7m2x9q.mc-ab12cd34")).toBeNull();
		expect(parseSftpUsername("K7M2X9QA.mc-ab12cd34")).toBeNull();
		expect(parseSftpUsername("k7m2x9qa")).toBeNull();
		expect(
			SftpAuthResultSchema.safeParse({ ok: false, reason: "nope" }).success
		).toBe(false);
	});
});

describe("metrics", () => {
	test("quiet window detection wraps around midnight", () => {
		const hours = Array.from({ length: 24 }, (_, h) =>
			h >= 2 && h < 22 ? 3 : 0
		);
		expect(suggestQuietWindow(hours)).toBeNull();
		const night = Array.from({ length: 24 }, (_, h) =>
			h >= 9 && h < 23 ? 2 : 0
		);
		expect(suggestQuietWindow(night)).toEqual({
			endHour: 9,
			hours: 10,
			startHour: 23,
		});
		expect(suggestQuietWindow(Array.from({ length: 24 }, () => 0))).toBeNull();
		expect(() => suggestQuietWindow([0])).toThrow();
	});

	test("memory pressure and query parsing", () => {
		expect(
			memoryPressureMinutes([
				{ memoryAvgBytes: 95, memoryLimitBytes: 100 },
				{ memoryAvgBytes: 50, memoryLimitBytes: 100 },
				{ memoryAvgBytes: 5, memoryLimitBytes: 0 },
			])
		).toBe(1);
		expect(MetricsQuerySchema.parse({ series: "cpu,memory,cpu" })).toEqual({
			range: "24h",
			series: ["cpu", "memory"],
		});
		expect(MetricsQuerySchema.parse({}).series).toHaveLength(6);
		expect(MetricsQuerySchema.safeParse({ series: "gpu" }).success).toBe(false);
	});
});

describe("plans, trial, fleet, public status, notifications", () => {
	test("plan limits and the trial offer", () => {
		for (const plan of PLAN_LIST) {
			expect(plan.backupSlots).toBeGreaterThan(0);
			expect(plan.metricsRetentionDays).toBeGreaterThan(0);
		}
		const trialPlan = PLANS[TRIAL.planId];
		expect(PLAN_LIST[0]?.id).toBe(TRIAL.planId);
		for (const gameId of TRIAL.games) {
			expect(planSupportsGame(trialPlan, GAMES[gameId])).toBe(true);
			expect(trialSupportsGame(gameId)).toBe(true);
		}
		expect(trialSupportsGame("cs2")).toBe(false);
		expect(serverLimits(trialPlan, true)).toMatchObject({
			backupSlots: 0,
			forcedIdleMinutes: 10,
			sftp: false,
		});
		expect(serverLimits(trialPlan, false).backupSlots).toBe(
			trialPlan.backupSlots
		);
		expect(gameMemoryMb(trialPlan)).toBeGreaterThan(0);
		expect(WAKER_TEXT.trialExhausted).toBe(TRIAL.exhaustedMessage);
	});

	test("waker and wake responses carry disabled reasons", () => {
		expect(
			WakeResponseSchema.parse({
				reason: "trial_exhausted",
				status: "rejected",
			}).reason
		).toBe("trial_exhausted");
		expect(
			WakerAssignmentSchema.safeParse({
				disabledReason: "trial_exhausted",
				gameId: "minecraft-java",
				ip: "203.0.113.9",
				maxPlayers: 20,
				name: "x",
				ports: [],
				serverId: "s1",
				state: "disabled",
			}).success
		).toBe(true);
	});

	test("admin emails and rollout batches", () => {
		expect([...parseAdminEmails(" Ops@Example.com, a@b.c  nope ")]).toEqual([
			"ops@example.com",
			"a@b.c",
		]);
		expect(parseAdminEmails(undefined).size).toBe(0);
		const ids = Array.from({ length: 25 }, (_, i) => `s${i}`);
		const batches = planRolloutBatches(ids, {
			batchSize: 10,
			canaryPercent: 5,
		});
		expect(batches.map((b) => b.length)).toEqual([2, 10, 10, 3]);
		expect(batches.flat()).toEqual(ids);
		expect(
			planRolloutBatches(ids, { batchSize: 30, canaryPercent: 0 })
		).toHaveLength(1);
		expect(planRolloutBatches([], { batchSize: 1, canaryPercent: 5 })).toEqual(
			[]
		);
	});

	test("public status helpers", () => {
		expect(escapeXml(`<a href="x">&'`)).toBe(
			"&lt;a href=&quot;x&quot;&gt;&amp;&apos;"
		);
		expect(
			badgeText({
				players: { max: 20, online: 3, sample: [] },
				state: "online",
			})
		).toBe("3/20 online");
		expect(badgeText({ players: null, state: "sleeping" })).toBe("sleeping");
	});

	test("every notification event has UI info", () => {
		for (const event of NOTIFICATION_EVENTS) {
			expect(NOTIFICATION_EVENT_INFO[event].label.length).toBeGreaterThan(0);
		}
		expect(NOTIFICATION_EVENTS).toContain("server.deletion_scheduled");
	});
});

describe("api DTOs stay backward compatible", () => {
	const V3_SERVER = {
		agentConnected: true,
		autoHibernate: { enabled: true, idleMinutes: 15 },
		billing: { currentPeriodEnd: null, mode: "free", subscriptionId: null },
		connectAddress: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		gameId: "minecraft-java",
		hostname: null,
		id: "s1",
		ipv4: null,
		ipv6: null,
		lastSeenAt: null,
		location: "fsn1",
		name: "Castle",
		planId: "spark",
		powerState: null,
		slug: "mc-abc123",
		status: "active",
		statusMessage: null,
		updatedAt: "2026-01-01T00:00:00.000Z",
		variables: {},
	};

	test("v3 server DTOs and job summaries parse; v4 fields are optional", () => {
		expect(GameServerDtoSchema.safeParse(V3_SERVER).success).toBe(true);
		expect(
			GameServerDtoSchema.safeParse({
				...V3_SERVER,
				extraPorts: [
					{
						label: "Geyser (Bedrock)",
						port: 19_132,
						preset: "geyser",
						protocol: "udp",
					},
				],
				publicStatus: {
					enabled: true,
					publicWake: false,
					showPlayerNames: false,
				},
				sftpEnabled: true,
				subdomain: "castle",
				trial: { deletionScheduledAt: null, freeHoursRemaining: 12.5 },
			}).success
		).toBe(true);
		expect(
			JobSummaryDtoSchema.parse({
				action: "redeploy",
				attempts: 1,
				createdAt: "x",
				finishedAt: null,
				id: "j1",
				scope: "network",
				serverId: "s1",
				startedAt: null,
				status: "queued",
			}).scope
		).toBe("network");
	});

	test("create and update inputs", () => {
		const created = CreateServerInputSchema.parse({
			gameId: "minecraft-java",
			location: "fsn1",
			name: "Castle",
			planId: "spark",
		});
		expect(created.trial).toBe(false);
		const update = UpdateServerInputSchema.parse({
			extraPorts: [{ preset: "geyser" }],
			subdomain: "Castle",
		});
		expect(update.subdomain).toBe("castle");
		expect(
			UpdateServerInputSchema.parse({ subdomain: null }).subdomain
		).toBeNull();
		expect(
			CatalogFeaturesSchema.safeParse({
				curseforge: false,
				dnsZone: null,
				offsiteBackups: false,
				publicStatus: false,
				sftp: true,
				trial: true,
				turnstileSiteKey: null,
				vanityDomains: false,
			}).success
		).toBe(true);
	});
});

describe("openapi route registry", () => {
	test("routes are unique, templated and carry access on server routes", () => {
		const keys = new Set<string>();
		for (const route of API_ROUTES) {
			const key = `${route.method} ${route.path}`;
			expect(keys.has(key)).toBe(false);
			keys.add(key);
			if (route.path.startsWith("/api/servers/{id}")) {
				expect(route.access).toBeDefined();
			}
			expect(route.path.includes(":")).toBe(false);
		}
		expect(toHonoPath("/api/servers/{id}/backups/{backupId}")).toBe(
			"/api/servers/:id/backups/:backupId"
		);
		expect(pathParams("/api/servers/{id}/backups/{backupId}")).toEqual([
			"id",
			"backupId",
		]);
	});

	test("the document builds with unique operation ids", () => {
		const doc = buildOpenApiDocument(API_ROUTES, {
			serverUrl: "https://api.example.com",
			version: "4.0.0",
		}) as {
			openapi: string;
			paths: Record<string, Record<string, { operationId: string }>>;
		};
		expect(doc.openapi).toBe("3.1.0");
		const ids = Object.values(doc.paths).flatMap((ops) =>
			Object.values(ops).map((op) => op.operationId)
		);
		expect(new Set(ids).size).toBe(API_ROUTES.length);
		expect(doc.paths).toHaveProperty([
			"/api/servers/{id}/backups/{backupId}/download",
			"get",
		]);
	});
});
