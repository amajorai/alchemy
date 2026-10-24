/**
 * One platform backup run (v3 H13), started by the `alchemy-backup-<kind>`
 * systemd units the platform supervisor installs when
 * `PLATFORM_BACKUP_S3_*` is set:
 *
 *   bun scripts/platform-backup.ts state   # restic backup of shared/.alchemy + .alchemy-local
 *   bun scripts/platform-backup.ts mongo   # mongodump --archive --gzip | restic backup --stdin
 *
 * Environment (from /etc/alchemy/platform-backup.env): RESTIC_REPOSITORY,
 * RESTIC_PASSWORD, AWS_*, DATABASE_URL, ALCHEMY_PLATFORM_SHARED_DIR,
 * ALCHEMY_REPO_ROOT, MONGO_HAS_PITR. After a successful snapshot it applies
 * the retention (7 daily, 4 weekly) and records the time in Mongo
 * (`platform_meta {_id: "backups"}.lastBackupAt.<kind>`), which
 * `/health/ready` reports.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveSync, spawn } from "bun";

import type { BackupKind } from "../packages/infra/src/platform-backup";
import {
	BACKUP_KINDS,
	backupMetaUpdate,
	PLATFORM_META_COLLECTION,
	resticForgetArgs,
	stateBackupPaths,
} from "../packages/infra/src/platform-backup";

const HOST_TAG = "alchemy-control";
export const MONGO_ARCHIVE_NAME = "mongo.archive.gz";
const MONGO_TIMEOUT_MS = 15_000;

const log = (message: string) => {
	console.log(`[platform-backup] ${message}`);
};

const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
	const value = env[name]?.trim();
	if (!value) {
		throw new Error(`${name} is required`);
	}
	return value;
};

/** Run a command with inherited stdio; throws on a non-zero exit. */
const run = async (cmd: string[], env: NodeJS.ProcessEnv): Promise<void> => {
	const proc = spawn(cmd, {
		env,
		stderr: "inherit",
		stdout: "inherit",
	});
	const code = await proc.exited;
	if (code !== 0) {
		throw new Error(`${cmd.slice(0, 2).join(" ")} exited with ${code}`);
	}
};

/** `restic init` unless the repository already exists. */
export const ensureRepository = async (env: NodeJS.ProcessEnv) => {
	const probe = spawn(["restic", "cat", "config"], {
		env,
		stderr: "ignore",
		stdout: "ignore",
	});
	if ((await probe.exited) === 0) {
		return;
	}
	log("initializing the restic repository");
	await run(["restic", "init"], env);
};

/** The `snapshot_id` of a `restic backup --json` run (its summary line). */
export const snapshotIdFromJson = (output: string): string | null => {
	for (const line of output.trim().split("\n").reverse()) {
		try {
			const message = JSON.parse(line) as {
				message_type?: string;
				snapshot_id?: string;
			};
			if (message.message_type === "summary" && message.snapshot_id) {
				return message.snapshot_id;
			}
		} catch {
			// progress lines and non-JSON noise
		}
	}
	return null;
};

/** `restic backup` arguments of the state backup for the paths that exist. */
export const stateBackupArgs = (paths: readonly string[]): string[] => [
	"backup",
	"--tag",
	"state",
	"--host",
	HOST_TAG,
	"--one-file-system",
	...paths,
];

const backupState = async (env: NodeJS.ProcessEnv): Promise<boolean> => {
	const shared = env.ALCHEMY_PLATFORM_SHARED_DIR?.trim() || undefined;
	const paths = stateBackupPaths(shared).filter((path) => existsSync(path));
	if (paths.length === 0) {
		log("no local Alchemy state to back up (state lives in Postgres?)");
		return false;
	}
	await run(["restic", ...stateBackupArgs(paths)], env);
	return true;
};

/**
 * `mongodump --archive --gzip | restic backup --stdin`. The URI goes into a
 * 0600 config file instead of argv (visible in `ps`). A failed dump forgets
 * the (partial) snapshot restic made from it.
 */
const backupMongo = async (env: NodeJS.ProcessEnv): Promise<boolean> => {
	if (env.MONGO_HAS_PITR?.trim() === "1") {
		log(
			"MONGO_HAS_PITR=1: Mongo has point-in-time backups; skipping mongodump"
		);
		return false;
	}
	const uri = requireEnv(env, "DATABASE_URL");
	const dir = mkdtempSync(join(tmpdir(), "alchemy-mongodump-"));
	const config = join(dir, "mongodump.yaml");
	try {
		writeFileSync(config, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
		const dump = spawn(
			["mongodump", `--config=${config}`, "--archive", "--gzip", "--quiet"],
			{ env, stderr: "inherit", stdout: "pipe" }
		);
		const restic = spawn(
			[
				"restic",
				"backup",
				"--json",
				"--stdin",
				"--stdin-filename",
				MONGO_ARCHIVE_NAME,
				"--tag",
				"mongo",
				"--host",
				HOST_TAG,
			],
			{ env, stderr: "inherit", stdin: dump.stdout, stdout: "pipe" }
		);
		const [dumpCode, resticCode, output] = await Promise.all([
			dump.exited,
			restic.exited,
			new Response(restic.stdout).text(),
		]);
		const snapshot = snapshotIdFromJson(output);
		if (dumpCode !== 0) {
			if (snapshot) {
				await run(["restic", "forget", snapshot], env);
			}
			throw new Error(`mongodump exited with ${dumpCode}`);
		}
		if (resticCode !== 0 || !snapshot) {
			throw new Error(`restic backup exited with ${resticCode}`);
		}
		log(`mongo snapshot ${snapshot}`);
		return true;
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
};

interface MongooseLike {
	connect: (uri: string, options: Record<string, unknown>) => Promise<unknown>;
	connection: {
		db?: {
			collection: (name: string) => {
				updateOne: (
					filter: Record<string, unknown>,
					update: Record<string, unknown>,
					options: { upsert: boolean }
				) => Promise<unknown>;
			};
		};
	};
	disconnect: () => Promise<void>;
}

/**
 * Record the success in `platform_meta`. Mongoose is resolved from
 * packages/db (this script has no dependencies of its own).
 */
const recordBackup = async (
	kind: BackupKind,
	env: NodeJS.ProcessEnv
): Promise<void> => {
	const repoRoot = env.ALCHEMY_REPO_ROOT?.trim() || join(import.meta.dir, "..");
	const modulePath = resolveSync("mongoose", join(repoRoot, "packages", "db"));
	const mongoose = ((await import(modulePath)) as { default: MongooseLike })
		.default;
	await mongoose.connect(requireEnv(env, "DATABASE_URL"), {
		serverSelectionTimeoutMS: MONGO_TIMEOUT_MS,
	});
	try {
		const { db } = mongoose.connection;
		if (!db) {
			throw new Error("mongoose connected without a database handle");
		}
		const { filter, update } = backupMetaUpdate(kind, new Date());
		await db
			.collection(PLATFORM_META_COLLECTION)
			.updateOne(filter, update, { upsert: true });
	} finally {
		await mongoose.disconnect();
	}
};

export const parseKind = (value: string | undefined): BackupKind => {
	const kind = BACKUP_KINDS.find((candidate) => candidate === value);
	if (!kind) {
		throw new Error(
			`Usage: bun scripts/platform-backup.ts <${BACKUP_KINDS.join("|")}>`
		);
	}
	return kind;
};

export async function main(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env
): Promise<number> {
	const kind = parseKind(argv[0]);
	requireEnv(env, "RESTIC_REPOSITORY");
	requireEnv(env, "RESTIC_PASSWORD");
	await ensureRepository(env);
	const backedUp =
		kind === "state" ? await backupState(env) : await backupMongo(env);
	if (!backedUp) {
		return 0;
	}
	await run(["restic", ...resticForgetArgs(kind)], env);
	await recordBackup(kind, env);
	log(`${kind} backup finished`);
	return 0;
}

if (import.meta.main) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		console.error(
			`[platform-backup] ${error instanceof Error ? error.message : String(error)}`
		);
		process.exitCode = 1;
	}
}
