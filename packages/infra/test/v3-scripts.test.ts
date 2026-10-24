import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GAME_LIST } from "@alchemy/shared/games";
import { layer as bunServicesLayer } from "@effect/platform-bun/BunServices";
import { AlchemyContext } from "alchemy";
import type { PersistedState } from "alchemy/State";
import { InMemoryService, makeLocalState } from "alchemy/State";
import { spawnSync } from "bun";
import { Effect } from "effect";

import {
	parseKind,
	snapshotIdFromJson,
	stateBackupArgs,
} from "../../../scripts/platform-backup";
import {
	parseDrillArgs,
	parseEnvFile,
	RPO_MS,
	recoveryPointCheck,
	stateFiles,
} from "../../../scripts/platform-restore-drill";
import {
	applyUpdates,
	GAMES_FILE,
	parseBearerChallenge,
	parseImageReference,
	planUpdates,
	resolveDigest,
	rewriteGameImage,
} from "../../../scripts/resolve-image-digests";
import { copyState, parseMigrateStateArgs } from "../src/migrate-state";
import {
	BACKUP_ENV_FILE,
	backupEnvFile,
	backupMetaUpdate,
	backupToolsInstallScript,
	backupUnits,
	PLATFORM_BACKUP_META_ID,
	PLATFORM_META_COLLECTION,
	readBackupInputs,
	resticForgetArgs,
} from "../src/platform-backup";

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const DIGEST_A = `sha256:${"a".repeat(64)}`;

describe("platform backups (v3 H13)", () => {
	const s3 = {
		PLATFORM_BACKUP_PASSWORD: "correct horse battery staple",
		PLATFORM_BACKUP_S3_ACCESS_KEY_ID: "AKIA",
		PLATFORM_BACKUP_S3_BUCKET: "alchemy-dr",
		PLATFORM_BACKUP_S3_ENDPOINT: "https://fsn1.your-objectstorage.com/",
		PLATFORM_BACKUP_S3_SECRET_ACCESS_KEY: 'se"cr\\et',
	};

	test("off unless PLATFORM_BACKUP_S3_* is set; complete config otherwise", () => {
		expect(readBackupInputs({})).toBeNull();
		const config = readBackupInputs(s3);
		expect(config?.repository).toBe(
			"s3:https://fsn1.your-objectstorage.com/alchemy-dr/alchemy-platform"
		);
		expect(config?.mongo).toBe(true);
		expect(config?.env).toMatchObject({
			AWS_ACCESS_KEY_ID: "AKIA",
			AWS_DEFAULT_REGION: "us-east-1",
			RESTIC_PASSWORD: s3.PLATFORM_BACKUP_PASSWORD,
		});
		expect(readBackupInputs({ ...s3, MONGO_HAS_PITR: "1" })?.mongo).toBe(false);
		expect(
			readBackupInputs({ ...s3, PLATFORM_BACKUP_S3_PREFIX: "/prod/dr/" })
				?.repository
		).toEndWith("/alchemy-dr/prod/dr");
	});

	test("rejects incomplete or unsafe settings", () => {
		const { PLATFORM_BACKUP_PASSWORD: _password, ...noPassword } = s3;
		expect(() => readBackupInputs(noPassword)).toThrow(
			"PLATFORM_BACKUP_PASSWORD"
		);
		expect(() =>
			readBackupInputs({ ...s3, PLATFORM_BACKUP_PASSWORD: "short" })
		).toThrow("at least 16");
		expect(() =>
			readBackupInputs({
				...s3,
				PLATFORM_BACKUP_S3_ENDPOINT: "http://insecure.example",
			})
		).toThrow("https://");
		expect(() =>
			readBackupInputs({ ...s3, PLATFORM_BACKUP_S3_BUCKET: "Bad_Bucket" })
		).toThrow("bucket");
		expect(() =>
			readBackupInputs({ ...s3, PLATFORM_BACKUP_S3_PREFIX: "a/../b" })
		).toThrow("safe path");
	});

	test("env file round-trips through the restore drill's parser", () => {
		const config = readBackupInputs(s3);
		if (!config) {
			throw new Error("expected a config");
		}
		const file = backupEnvFile(config, {
			databaseUrl: "mongodb+srv://u:p@db.example/app?x=1",
		});
		const parsed = parseEnvFile(file);
		expect(parsed.AWS_SECRET_ACCESS_KEY).toBe(
			s3.PLATFORM_BACKUP_S3_SECRET_ACCESS_KEY
		);
		expect(parsed.DATABASE_URL).toBe("mongodb+srv://u:p@db.example/app?x=1");
		expect(parsed.ALCHEMY_REPO_ROOT).toBe("/mnt/platform/current");
		expect(parsed.ALCHEMY_PLATFORM_SHARED_DIR).toBe("/mnt/platform/shared");
		expect(parsed.MONGO_HAS_PITR).toBe("0");
		expect(() =>
			backupEnvFile(config, { databaseUrl: "mongodb://x\nEVIL=1" })
		).toThrow("single line");
	});

	test("timers: hourly state, nightly mongo (skipped with PITR)", () => {
		const config = readBackupInputs(s3);
		const pitr = readBackupInputs({ ...s3, MONGO_HAS_PITR: "1" });
		if (!(config && pitr)) {
			throw new Error("expected configs");
		}
		const units = backupUnits(config);
		expect(units.map((unit) => unit.name)).toEqual([
			"alchemy-backup-state.service",
			"alchemy-backup-state.timer",
			"alchemy-backup-mongo.service",
			"alchemy-backup-mongo.timer",
		]);
		const [stateService, stateTimer, , mongoTimer] = units;
		expect(stateService?.content).toContain(
			`EnvironmentFile=${BACKUP_ENV_FILE}`
		);
		expect(stateService?.content).toContain(
			"ExecStart=/usr/local/bin/bun /mnt/platform/current/scripts/platform-backup.ts state"
		);
		expect(stateTimer?.content).toContain("OnCalendar=hourly");
		expect(stateTimer?.content).toContain("Persistent=true");
		expect(mongoTimer?.content).toContain("OnCalendar=*-*-* 03:17:00");
		expect(backupUnits(pitr).map((unit) => unit.name)).toEqual([
			"alchemy-backup-state.service",
			"alchemy-backup-state.timer",
		]);
	});

	test("tools installer parses; retention and the meta record", () => {
		for (const mongo of [true, false]) {
			const dir = tempDir("alchemy-tools-");
			const file = join(dir, "install.sh");
			writeFileSync(file, backupToolsInstallScript({ mongo }));
			expect(spawnSync(["bash", "-n", file]).exitCode).toBe(0);
		}
		expect(backupToolsInstallScript({ mongo: true })).toContain(
			"4B0752C1BCA238C0B4EE14DC41DE058A4E7DCA05"
		);
		expect(backupToolsInstallScript({ mongo: false })).not.toContain("mongodb");
		expect(resticForgetArgs("state")).toEqual([
			"forget",
			"--tag",
			"state",
			"--group-by",
			"tags",
			"--keep-daily",
			"7",
			"--keep-weekly",
			"4",
			"--prune",
		]);
		const at = new Date("2026-01-02T03:04:05.000Z");
		expect(PLATFORM_META_COLLECTION).toBe("platform_meta");
		expect(backupMetaUpdate("mongo", at)).toEqual({
			filter: { _id: PLATFORM_BACKUP_META_ID },
			update: { $set: { "lastBackupAt.mongo": at } },
		});
	});

	test("backup script helpers", () => {
		expect(parseKind("state")).toBe("state");
		expect(() => parseKind("everything")).toThrow("Usage");
		expect(stateBackupArgs(["/a", "/b"])).toEqual([
			"backup",
			"--tag",
			"state",
			"--host",
			"alchemy-control",
			"--one-file-system",
			"/a",
			"/b",
		]);
		const output = [
			'{"message_type":"status","percent_done":0.5}',
			"not json",
			'{"message_type":"summary","snapshot_id":"abc123"}',
		].join("\n");
		expect(snapshotIdFromJson(output)).toBe("abc123");
		expect(snapshotIdFromJson('{"message_type":"status"}')).toBeNull();
	});

	test("restore drill helpers", () => {
		const now = Date.parse("2026-06-01T12:00:00Z");
		expect(
			recoveryPointCheck(
				"state RPO",
				{ id: "1", short_id: "s1", time: "2026-06-01T11:00:00Z" },
				RPO_MS.state,
				now
			)
		).toMatchObject({ ok: true });
		expect(
			recoveryPointCheck(
				"state RPO",
				{ id: "1", time: "2026-06-01T08:00:00Z" },
				RPO_MS.state,
				now
			).ok
		).toBe(false);
		expect(recoveryPointCheck("mongo RPO", null, RPO_MS.mongo).ok).toBe(false);

		const root = tempDir("alchemy-drill-");
		const state = join(root, "mnt", "platform", "shared", ".alchemy", "state");
		mkdirSync(join(state, "GameServer", "gs-a"), { recursive: true });
		writeFileSync(join(state, "GameServer", "gs-a", "Vm.json"), "{}");
		writeFileSync(join(root, "other.json"), "{}");
		expect(stateFiles(root)).toEqual([
			join(state, "GameServer", "gs-a", "Vm.json"),
		]);

		expect(parseDrillArgs([])).toEqual({
			envFile: BACKUP_ENV_FILE,
			mongoTargetUri: undefined,
		});
		expect(
			parseDrillArgs(["--mongo-target-uri", "mongodb://scratch/db"])
				.mongoTargetUri
		).toBe("mongodb://scratch/db");
		expect(() => parseDrillArgs(["--nope", "x"])).toThrow("Unknown");
		expect(() => parseDrillArgs(["--env-file"])).toThrow("needs a value");
	});
});

describe("migrate-state (v3 H13)", () => {
	const record = (logicalId: string, attr: Record<string, unknown>) =>
		({
			attr,
			bindings: [],
			downstream: [],
			fqn: logicalId,
			instanceId: `i-${logicalId}`,
			logicalId,
			namespace: undefined,
			props: {},
			providerVersion: 0,
			resourceType: "Hetzner.Server",
			status: "created",
		}) as unknown as PersistedState;

	const withLocal = <A, E>(
		dotAlchemy: string,
		body: (
			local: Effect.Success<ReturnType<typeof makeLocalState>>
		) => Effect.Effect<A, E>
	) =>
		Effect.runPromise(
			makeLocalState().pipe(
				Effect.flatMap(body),
				Effect.provideService(AlchemyContext, {
					adopt: false,
					dev: false,
					dotAlchemy,
					updateStateStore: false,
				}),
				Effect.provide(bunServicesLayer)
			)
		);

	test("copies records and outputs, never deletes, reports conflicts", async () => {
		const dotAlchemy = join(tempDir("alchemy-migrate-"), ".alchemy");
		const report = await withLocal(dotAlchemy, (local) =>
			Effect.gen(function* () {
				yield* local.set({
					fqn: "Vm",
					stack: "GameServer",
					stage: "gs-a",
					value: record("Vm", { id: 1 }),
				});
				yield* local.set({
					fqn: "Ip",
					stack: "GameServer",
					stage: "gs-a",
					value: record("Ip", { ip: "203.0.113.1" }),
				});
				yield* local.setOutput({
					stack: "GameServer",
					stage: "gs-a",
					value: { running: true },
				});
				const destination = yield* InMemoryService();
				// Pre-existing: one identical, one different, one unrelated record.
				yield* destination.set({
					fqn: "Ip",
					stack: "GameServer",
					stage: "gs-a",
					value: record("Ip", { ip: "203.0.113.99" }),
				});
				yield* destination.set({
					fqn: "Other",
					stack: "GameServer",
					stage: "gs-z",
					value: record("Other", {}),
				});

				const dry = yield* copyState(local, destination, { dryRun: true });
				expect(dry).toMatchObject({ conflicts: 1, copied: 2, dryRun: true });
				expect(
					yield* destination.get({
						fqn: "Vm",
						stack: "GameServer",
						stage: "gs-a",
					})
				).toBeUndefined();

				const first = yield* copyState(local, destination);
				expect(first).toMatchObject({ conflicts: 1, copied: 2, identical: 0 });
				expect(
					yield* destination.getOutput({ stack: "GameServer", stage: "gs-a" })
				).toEqual({ running: true });
				const kept = yield* destination.get({
					fqn: "Ip",
					stack: "GameServer",
					stage: "gs-a",
				});
				expect((kept as unknown as { attr: { ip: string } }).attr.ip).toBe(
					"203.0.113.99"
				);

				const forced = yield* copyState(local, destination, {
					overwrite: true,
				});
				expect(forced).toMatchObject({ identical: 2, overwritten: 1 });
				expect(
					yield* destination.list({ stack: "GameServer", stage: "gs-z" })
				).toEqual(["Other"]);
				return yield* copyState(local, destination, { stacks: ["Platform"] });
			})
		);
		expect(report.entries).toEqual([]);
	});

	test("CLI arguments", () => {
		expect(parseMigrateStateArgs([], "/repo")).toEqual({
			dir: "/repo",
			dryRun: false,
			overwrite: false,
			stacks: [],
		});
		expect(
			parseMigrateStateArgs(
				[
					"--dir",
					"shared",
					"--dry-run",
					"--stack",
					"GameServer",
					"--overwrite",
				],
				"/mnt/platform"
			)
		).toEqual({
			dir: "/mnt/platform/shared",
			dryRun: true,
			overwrite: true,
			stacks: ["GameServer"],
		});
		expect(() => parseMigrateStateArgs(["--dir"])).toThrow("needs a value");
		expect(() => parseMigrateStateArgs(["--force"])).toThrow("Unknown");
	});
});

describe("image digest resolver (v3 H5)", () => {
	test("parses image references", () => {
		expect(parseImageReference("itzg/minecraft-server:latest")).toEqual({
			registry: "registry-1.docker.io",
			repository: "itzg/minecraft-server",
			tag: "latest",
		});
		expect(parseImageReference("ubuntu")).toEqual({
			registry: "registry-1.docker.io",
			repository: "library/ubuntu",
			tag: "latest",
		});
		expect(parseImageReference("ghcr.io/org/app:1.2")).toEqual({
			registry: "ghcr.io",
			repository: "org/app",
			tag: "1.2",
		});
		expect(parseImageReference("localhost:5000/app:dev").registry).toBe(
			"localhost:5000"
		);
		expect(parseImageReference(`docker.io/org/app@${DIGEST_A}`)).toEqual({
			registry: "registry-1.docker.io",
			repository: "org/app",
			tag: "latest",
		});
	});

	test("parses bearer challenges", () => {
		expect(
			parseBearerChallenge(
				'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:itzg/x:pull"'
			)
		).toEqual({
			realm: "https://auth.docker.io/token",
			scope: "repository:itzg/x:pull",
			service: "registry.docker.io",
		});
		expect(parseBearerChallenge('Basic realm="x"')).toBeNull();
		expect(parseBearerChallenge(null)).toBeNull();
	});

	const index = JSON.stringify({
		manifests: [
			{ platform: { architecture: "amd64", os: "linux" } },
			{ platform: { architecture: "arm64", os: "linux" } },
		],
		mediaType: "application/vnd.oci.image.index.v1+json",
	});
	const indexDigest = `sha256:${createHash("sha256").update(index).digest("hex")}`;

	const fakeRegistry = (options: { body?: string; digest?: string } = {}) => {
		const calls: string[] = [];
		const fetchImpl = (input: string, init?: RequestInit) => {
			calls.push(input);
			const headers = new Headers(init?.headers);
			if (input.startsWith("https://auth.example/token")) {
				return Promise.resolve(Response.json({ token: "anon" }));
			}
			if (headers.get("authorization") !== "Bearer anon") {
				return Promise.resolve(
					new Response("", {
						headers: {
							"www-authenticate":
								'Bearer realm="https://auth.example/token",service="registry.docker.io",scope="repository:itzg/minecraft-server:pull"',
						},
						status: 401,
					})
				);
			}
			return Promise.resolve(
				new Response(options.body ?? index, {
					headers: { "docker-content-digest": options.digest ?? indexDigest },
				})
			);
		};
		return { calls, fetchImpl };
	};

	test("resolves the index digest with an anonymous token", async () => {
		const { calls, fetchImpl } = fakeRegistry();
		const resolved = await resolveDigest(
			"itzg/minecraft-server:latest",
			fetchImpl
		);
		expect(resolved).toEqual({
			digest: indexDigest,
			platforms: ["linux/amd64", "linux/arm64"],
		});
		expect(calls[0]).toBe(
			"https://registry-1.docker.io/v2/itzg/minecraft-server/manifests/latest"
		);
		expect(calls[1]).toContain(
			"scope=repository%3Aitzg%2Fminecraft-server%3Apull"
		);
	});

	test("refuses a digest header that does not match the body, or no amd64", async () => {
		await expect(
			resolveDigest(
				"itzg/minecraft-server:latest",
				fakeRegistry({ digest: DIGEST_A }).fetchImpl
			)
		).rejects.toThrow("does not match");
		const armOnly = JSON.stringify({
			manifests: [{ platform: { architecture: "arm64", os: "linux" } }],
		});
		const armDigest = `sha256:${createHash("sha256").update(armOnly).digest("hex")}`;
		await expect(
			resolveDigest(
				"itzg/minecraft-server:latest",
				fakeRegistry({ body: armOnly, digest: armDigest }).fetchImpl
			)
		).rejects.toThrow("linux/amd64");
	});

	test("rewrites exactly the game's image line (wrapped or not)", () => {
		const source = `const GAMES = {
	a: {
		image:
			"itzg/minecraft-server@sha256:${"b".repeat(64)}",
		imageTag: "itzg/minecraft-server:latest",
	},
	b: {
		image: "cm2network/tf2:latest",
		imageTag: "cm2network/tf2:latest",
	},
};`;
		const pinned = `cm2network/tf2@${DIGEST_A}`;
		const next = rewriteGameImage(source, "cm2network/tf2:latest", pinned);
		expect(next).toContain(
			`image: "${pinned}",\n\t\timageTag: "cm2network/tf2:latest"`
		);
		const java = `itzg/minecraft-server@${DIGEST_A}`;
		expect(
			rewriteGameImage(next, "itzg/minecraft-server:latest", java)
		).toContain(`image:\n\t\t\t"${java}"`);
		expect(() => rewriteGameImage(source, "missing:latest", pinned)).toThrow(
			"found 0"
		);
	});

	test("the real catalog is pinned and every game is rewritable", async () => {
		const source = readFileSync(GAMES_FILE, "utf8");
		for (const game of GAME_LIST) {
			expect(game.image).toStartWith(
				`${game.imageTag.slice(0, game.imageTag.lastIndexOf(":"))}@sha256:`
			);
		}
		// Plan against a fake registry: every game resolves and applies cleanly.
		const { fetchImpl } = fakeRegistry();
		const updates = await planUpdates(GAME_LIST, fetchImpl);
		expect(updates).toHaveLength(GAME_LIST.length);
		const next = applyUpdates(source, updates);
		for (const update of updates) {
			expect(next).toContain(update.image);
		}
	});
});
