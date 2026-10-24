/**
 * Quarterly restore drill for the platform backups (v3 H13). Run on the
 * control VM (or any machine with restic, mongorestore and the backup
 * credentials); it never touches the live state:
 *
 *   bun scripts/platform-restore-drill.ts [--env-file /etc/alchemy/platform-backup.env]
 *                                         [--mongo-target-uri mongodb://scratch/db]
 *
 * 1. State: restores the newest `state` snapshot into a temp directory and
 *    parses every Alchemy state file in it.
 * 2. Mongo (unless MONGO_HAS_PITR=1): streams the newest `mongo` archive into
 *    `mongorestore --dryRun` against DATABASE_URL, or performs a real restore
 *    (`--drop`) into `--mongo-target-uri`, which must differ from DATABASE_URL.
 * 3. Checks the recovery point: the newest state snapshot must be younger
 *    than 2 h and the newest Mongo snapshot younger than 26 h.
 *
 * Exit code 0 only when every check passed. Paste the printed report into
 * the DR log.
 */
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawn } from "bun";

import { BACKUP_ENV_FILE } from "../packages/infra/src/platform-backup";
import { MONGO_ARCHIVE_NAME } from "./platform-backup";

const HOUR_MS = 60 * 60 * 1000;
/** Recovery point objectives the drill enforces. */
export const RPO_MS = { mongo: 26 * HOUR_MS, state: 2 * HOUR_MS } as const;
const ENV_LINE = /^([A-Z_][A-Z0-9_]*)="((?:[^"\\]|\\.)*)"$/;
const ESCAPE = /\\(.)/g;

export interface DrillCheck {
	readonly detail: string;
	readonly name: string;
	readonly ok: boolean;
}

/** Parse the `KEY="value"` env file the supervisor writes (`backupEnvFile`). */
export function parseEnvFile(content: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const line of content.split("\n")) {
		const match = ENV_LINE.exec(line.trim());
		if (match?.[1] !== undefined && match[2] !== undefined) {
			values[match[1]] = match[2].replace(ESCAPE, "$1");
		}
	}
	return values;
}

interface Snapshot {
	id: string;
	short_id?: string;
	time: string;
}

const capture = async (
	cmd: string[],
	env: NodeJS.ProcessEnv
): Promise<string> => {
	const proc = spawn(cmd, { env, stderr: "inherit", stdout: "pipe" });
	const [code, output] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
	]);
	if (code !== 0) {
		throw new Error(`${cmd.slice(0, 2).join(" ")} exited with ${code}`);
	}
	return output;
};

const latestSnapshot = async (
	tag: string,
	env: NodeJS.ProcessEnv
): Promise<Snapshot | null> => {
	const output = await capture(
		["restic", "snapshots", "--json", "--tag", tag, "--latest", "1"],
		env
	);
	const snapshots = JSON.parse(output || "[]") as Snapshot[];
	return snapshots.at(-1) ?? null;
};

/** Every `*.json` below a `.alchemy/state` directory. */
export function stateFiles(root: string): string[] {
	const found: string[] = [];
	const walk = (dir: string, inState: boolean) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(
					path,
					inState || (entry.name === "state" && dir.endsWith(".alchemy"))
				);
			} else if (inState && entry.name.endsWith(".json")) {
				found.push(path);
			}
		}
	};
	walk(root, false);
	return found;
}

export const recoveryPointCheck = (
	name: string,
	snapshot: Snapshot | null,
	maxAgeMs: number,
	now: number = Date.now()
): DrillCheck => {
	if (!snapshot) {
		return { detail: "no snapshot", name, ok: false };
	}
	const ageMs = now - Date.parse(snapshot.time);
	const hours = (ageMs / HOUR_MS).toFixed(1);
	return {
		detail: `newest ${snapshot.short_id ?? snapshot.id} is ${hours} h old (max ${maxAgeMs / HOUR_MS} h)`,
		name,
		ok: ageMs <= maxAgeMs,
	};
};

const drillState = async (env: NodeJS.ProcessEnv): Promise<DrillCheck[]> => {
	const snapshot = await latestSnapshot("state", env);
	const checks = [recoveryPointCheck("state RPO", snapshot, RPO_MS.state)];
	if (!snapshot) {
		return checks;
	}
	const target = mkdtempSync(join(tmpdir(), "alchemy-drill-state-"));
	try {
		await capture(
			["restic", "restore", snapshot.id, "--target", target, "--quiet"],
			env
		);
		const files = stateFiles(target);
		let invalid = 0;
		for (const file of files) {
			try {
				JSON.parse(readFileSync(file, "utf8"));
			} catch {
				invalid += 1;
			}
		}
		checks.push({
			detail: `${files.length} state files restored, ${invalid} unreadable`,
			name: "state restore",
			ok: files.length > 0 && invalid === 0,
		});
	} finally {
		rmSync(target, { force: true, recursive: true });
	}
	return checks;
};

const drillMongo = async (
	env: NodeJS.ProcessEnv,
	targetUri: string | undefined
): Promise<DrillCheck[]> => {
	const snapshot = await latestSnapshot("mongo", env);
	const checks = [recoveryPointCheck("mongo RPO", snapshot, RPO_MS.mongo)];
	if (!snapshot) {
		return checks;
	}
	const liveUri = env.DATABASE_URL?.trim();
	if (targetUri && targetUri === liveUri) {
		throw new Error("--mongo-target-uri must not be the live DATABASE_URL");
	}
	const uri = targetUri ?? liveUri;
	if (!uri) {
		throw new Error("DATABASE_URL (or --mongo-target-uri) is required");
	}
	const dir = mkdtempSync(join(tmpdir(), "alchemy-drill-mongo-"));
	try {
		const config = join(dir, "mongorestore.yaml");
		writeFileSync(config, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
		const dump = spawn(
			["restic", "dump", snapshot.id, `/${MONGO_ARCHIVE_NAME}`],
			{ env, stderr: "inherit", stdout: "pipe" }
		);
		const restore = spawn(
			[
				"mongorestore",
				`--config=${config}`,
				"--archive",
				"--gzip",
				...(targetUri ? ["--drop"] : ["--dryRun"]),
			],
			{ env, stderr: "inherit", stdin: dump.stdout, stdout: "inherit" }
		);
		const [dumpCode, restoreCode] = await Promise.all([
			dump.exited,
			restore.exited,
		]);
		checks.push({
			detail: `restic dump ${dumpCode}, mongorestore ${targetUri ? "into the target" : "--dryRun"} ${restoreCode}`,
			name: "mongo restore",
			ok: dumpCode === 0 && restoreCode === 0,
		});
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
	return checks;
};

export interface DrillArgs {
	readonly envFile: string;
	readonly mongoTargetUri: string | undefined;
}

export function parseDrillArgs(argv: readonly string[]): DrillArgs {
	let envFile = BACKUP_ENV_FILE;
	let mongoTargetUri: string | undefined;
	const rest = [...argv];
	while (rest.length > 0) {
		const flag = rest.shift();
		const value = rest.shift();
		if (!value) {
			throw new Error(`${flag ?? "argument"} needs a value`);
		}
		if (flag === "--env-file") {
			envFile = value;
		} else if (flag === "--mongo-target-uri") {
			mongoTargetUri = value;
		} else {
			throw new Error(`Unknown argument "${flag}"`);
		}
	}
	return { envFile, mongoTargetUri };
}

export async function main(argv: readonly string[]): Promise<number> {
	const args = parseDrillArgs(argv);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...(existsSync(args.envFile)
			? parseEnvFile(readFileSync(args.envFile, "utf8"))
			: {}),
	};
	if (!(env.RESTIC_REPOSITORY && env.RESTIC_PASSWORD)) {
		throw new Error(
			`RESTIC_REPOSITORY and RESTIC_PASSWORD are required (${args.envFile} not found?)`
		);
	}
	const startedAt = new Date();
	const checks = [
		...(await drillState(env)),
		...(env.MONGO_HAS_PITR === "1"
			? [
					{
						detail:
							"MONGO_HAS_PITR=1: restore Mongo with the provider's tooling",
						name: "mongo restore",
						ok: true,
					},
				]
			: await drillMongo(env, args.mongoTargetUri)),
	];
	console.log(
		`Restore drill ${startedAt.toISOString()} (${env.RESTIC_REPOSITORY})`
	);
	for (const check of checks) {
		console.log(
			`${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`
		);
	}
	return checks.every((check) => check.ok) ? 0 : 1;
}

if (import.meta.main) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		console.error(
			`[restore-drill] ${error instanceof Error ? error.message : String(error)}`
		);
		process.exitCode = 1;
	}
}
