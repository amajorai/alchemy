/**
 * Control-plane disaster recovery (v3 H13): restic backups of the Alchemy
 * state and Mongo to S3-compatible object storage, run by systemd timers
 * that the platform supervisor installs when `PLATFORM_BACKUP_S3_*` is set.
 *
 *   alchemy-backup-state.timer   hourly   restic backup shared/.alchemy shared/.alchemy-local
 *   alchemy-backup-mongo.timer   nightly  mongodump --archive --gzip | restic backup --stdin
 *                                         (not installed when MONGO_HAS_PITR=1)
 *
 * Both keep 7 daily and 4 weekly snapshots and record their success in
 * Mongo: `platform_meta` document `{_id: "backups"}`, fields
 * `lastBackupAt.state` / `lastBackupAt.mongo` (Dates). `/health/ready`
 * reports them (`HealthReadyDto.state.lastBackupAt`).
 *
 * Side-effect free: the supervisor (runtime) and the Platform stack (plan
 * time) both import it, and so does `scripts/platform-backup.ts`.
 */
import { SHELL_HELPERS } from "./cloud-init";
import {
	PLATFORM_CURRENT_DIR,
	PLATFORM_SHARED_DIR,
	SHARED_RELEASE_ENTRIES,
} from "./platform-paths";

/** Mongo collection + document the backup timers write their last success to. */
export const PLATFORM_META_COLLECTION = "platform_meta";
export const PLATFORM_BACKUP_META_ID = "backups";

export const BACKUP_KINDS = ["state", "mongo"] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

/** `restic forget` retention for every kind. */
export const BACKUP_RETENTION = { keepDaily: 7, keepWeekly: 4 } as const;

/** systemd `OnCalendar` schedules. */
export const BACKUP_SCHEDULES: Record<BackupKind, string> = {
	mongo: "*-*-* 03:17:00",
	state: "hourly",
};

export const BACKUP_ENV_FILE = "/etc/alchemy/platform-backup.env";
export const BACKUP_UNIT_DIR = "/etc/systemd/system";
export const backupUnitName = (kind: BackupKind): string =>
	`alchemy-backup-${kind}`;

/** Pinned primary key of MongoDB's apt repository (mongodb-database-tools). */
export const MONGODB_APT_KEY_FINGERPRINT =
	"4B0752C1BCA238C0B4EE14DC41DE058A4E7DCA05";
const MONGODB_APT_KEY_URL = "https://pgp.mongodb.com/server-8.0.asc";
const MONGODB_APT_SERIES = "8.0";

const MIN_PASSWORD_LENGTH = 16;
const S3_PREFIX = "PLATFORM_BACKUP_S3_";
const DEFAULT_REGION = "us-east-1";
const DEFAULT_PATH_PREFIX = "alchemy-platform";
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PATH_PREFIX = /^[A-Za-z0-9._/-]{1,128}$/;
const TRAILING_SLASHES = /\/+$/;
const EDGE_SLASHES = /^\/+|\/+$/g;
const ENV_VALUE_FORBIDDEN = /[\r\n\0]/;

export interface BackupConfig {
	/** Environment of the backup units (restic + AWS credentials). */
	readonly env: Record<string, string>;
	/** False when Mongo has point-in-time recovery (`MONGO_HAS_PITR=1`). */
	readonly mongo: boolean;
	/** restic repository, e.g. `s3:https://fsn1.your-objectstorage.com/bucket/alchemy-platform`. */
	readonly repository: string;
}

const optional = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
	env[name]?.trim() || undefined;

const requireBackupEnv = (env: NodeJS.ProcessEnv, name: string): string => {
	const value = optional(env, name);
	if (!value) {
		throw new Error(
			`${name} is required when any ${S3_PREFIX}* variable is set (platform backups)`
		);
	}
	return value;
};

/**
 * Parse `PLATFORM_BACKUP_S3_*` (+ `PLATFORM_BACKUP_PASSWORD`,
 * `MONGO_HAS_PITR`). Returns null when no `PLATFORM_BACKUP_S3_*` variable
 * is set (backups off); throws when they are set but incomplete.
 *
 * | Var | |
 * | --- | --- |
 * | `PLATFORM_BACKUP_S3_ENDPOINT` | https endpoint, e.g. `https://fsn1.your-objectstorage.com` |
 * | `PLATFORM_BACKUP_S3_BUCKET` | bucket (must exist) |
 * | `PLATFORM_BACKUP_S3_ACCESS_KEY_ID`, `PLATFORM_BACKUP_S3_SECRET_ACCESS_KEY` | credentials |
 * | `PLATFORM_BACKUP_S3_REGION` | default `us-east-1` |
 * | `PLATFORM_BACKUP_S3_PREFIX` | path inside the bucket, default `alchemy-platform` |
 * | `PLATFORM_BACKUP_PASSWORD` | restic repository password (>= 16 chars; keep a copy offline) |
 * | `MONGO_HAS_PITR` | `1`: Mongo has its own point-in-time backups; skip mongodump |
 */
export function readBackupInputs(env: NodeJS.ProcessEnv): BackupConfig | null {
	const enabled = Object.entries(env).some(
		([key, value]) => key.startsWith(S3_PREFIX) && value?.trim()
	);
	if (!enabled) {
		return null;
	}
	const endpoint = requireBackupEnv(env, `${S3_PREFIX}ENDPOINT`).replace(
		TRAILING_SLASHES,
		""
	);
	if (!endpoint.startsWith("https://")) {
		throw new Error(`${S3_PREFIX}ENDPOINT must be an https:// URL`);
	}
	if (!URL.canParse(endpoint)) {
		throw new Error(`${S3_PREFIX}ENDPOINT is not a URL: "${endpoint}"`);
	}
	const bucket = requireBackupEnv(env, `${S3_PREFIX}BUCKET`);
	if (!BUCKET.test(bucket)) {
		throw new Error(
			`${S3_PREFIX}BUCKET "${bucket}" is not a valid bucket name`
		);
	}
	const prefix = (
		optional(env, `${S3_PREFIX}PREFIX`) ?? DEFAULT_PATH_PREFIX
	).replace(EDGE_SLASHES, "");
	if (!PATH_PREFIX.test(prefix) || prefix.split("/").includes("..")) {
		throw new Error(`${S3_PREFIX}PREFIX "${prefix}" is not a safe path`);
	}
	const password = requireBackupEnv(env, "PLATFORM_BACKUP_PASSWORD");
	if (password.length < MIN_PASSWORD_LENGTH) {
		throw new Error(
			`PLATFORM_BACKUP_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`
		);
	}
	const repository = `s3:${endpoint}/${bucket}/${prefix}`;
	return {
		env: {
			AWS_ACCESS_KEY_ID: requireBackupEnv(env, `${S3_PREFIX}ACCESS_KEY_ID`),
			AWS_DEFAULT_REGION: optional(env, `${S3_PREFIX}REGION`) ?? DEFAULT_REGION,
			AWS_SECRET_ACCESS_KEY: requireBackupEnv(
				env,
				`${S3_PREFIX}SECRET_ACCESS_KEY`
			),
			RESTIC_PASSWORD: password,
			RESTIC_REPOSITORY: repository,
		},
		mongo: optional(env, "MONGO_HAS_PITR") !== "1",
		repository,
	};
}

/** systemd `EnvironmentFile` line (double-quoted; no expansion happens there). */
const envLine = (key: string, value: string): string => {
	if (ENV_VALUE_FORBIDDEN.test(value)) {
		throw new Error(`${key} must be a single line`);
	}
	return `${key}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
};

/**
 * Content of {@link BACKUP_ENV_FILE} (written 0600): the restic/AWS
 * credentials, `DATABASE_URL` for mongodump and the meta record, and the
 * directories the backup script works with.
 */
export function backupEnvFile(
	config: BackupConfig,
	extra: { databaseUrl: string }
): string {
	const values: Record<string, string> = {
		...config.env,
		ALCHEMY_PLATFORM_SHARED_DIR: PLATFORM_SHARED_DIR,
		ALCHEMY_REPO_ROOT: PLATFORM_CURRENT_DIR,
		DATABASE_URL: extra.databaseUrl,
		MONGO_HAS_PITR: config.mongo ? "0" : "1",
		RESTIC_CACHE_DIR: "/var/cache/restic",
	};
	return `${Object.keys(values)
		.sort()
		.map((key) => envLine(key, values[key] ?? ""))
		.join("\n")}\n`;
}

export interface UnitFile {
	readonly content: string;
	/** File name inside {@link BACKUP_UNIT_DIR}. */
	readonly name: string;
}

/** The `.service` + `.timer` pair of one backup kind. */
export function backupUnitFiles(
	kind: BackupKind,
	options: { bunPath?: string } = {}
): UnitFile[] {
	const unit = backupUnitName(kind);
	const bun = options.bunPath ?? "/usr/local/bin/bun";
	return [
		{
			content: `[Unit]
Description=Alchemy Game Cloud platform backup (${kind})
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=${BACKUP_ENV_FILE}
WorkingDirectory=${PLATFORM_CURRENT_DIR}
ExecStart=${bun} ${PLATFORM_CURRENT_DIR}/scripts/platform-backup.ts ${kind}
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=6h
`,
			name: `${unit}.service`,
		},
		{
			content: `[Unit]
Description=Alchemy Game Cloud platform backup (${kind}) schedule

[Timer]
OnCalendar=${BACKUP_SCHEDULES[kind]}
RandomizedDelaySec=5min
Persistent=true

[Install]
WantedBy=timers.target
`,
			name: `${unit}.timer`,
		},
	];
}

/** Every backup unit file for a config (the mongo pair only without PITR). */
export function backupUnits(config: BackupConfig): UnitFile[] {
	return BACKUP_KINDS.filter(
		(kind) => kind === "state" || config.mongo
	).flatMap((kind) => backupUnitFiles(kind));
}

/**
 * Installs restic (Ubuntu archive) and, for Mongo backups,
 * mongodb-database-tools from MongoDB's apt repository (signing key
 * pinned). Idempotent; run by the supervisor as root.
 */
export function backupToolsInstallScript(options: { mongo: boolean }): string {
	const mongo = options.mongo
		? `
if ! command -v mongodump >/dev/null 2>&1; then
  if add_apt_key ${MONGODB_APT_KEY_URL} ${MONGODB_APT_KEY_FINGERPRINT} /usr/share/keyrings/mongodb-server-${MONGODB_APT_SERIES}.gpg; then
    . /etc/os-release
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/mongodb-server-${MONGODB_APT_SERIES}.gpg] https://repo.mongodb.org/apt/ubuntu $VERSION_CODENAME/mongodb-org/${MONGODB_APT_SERIES} multiverse" > /etc/apt/sources.list.d/mongodb-org-${MONGODB_APT_SERIES}.list
    retry apt-get -o DPkg::Lock::Timeout=600 update
    apt_install mongodb-database-tools
  fi
  command -v mongodump >/dev/null 2>&1 || { log "mongodump is not installed"; exit 1; }
fi
`
		: "";
	return `#!/bin/bash
set -uo pipefail
export DEBIAN_FRONTEND=noninteractive
${SHELL_HELPERS}
if ! command -v restic >/dev/null 2>&1; then
  retry apt-get -o DPkg::Lock::Timeout=600 update
  apt_install restic
fi
command -v restic >/dev/null 2>&1 || { log "restic is not installed"; exit 1; }
${mongo}`;
}

/** Paths the state backup covers (those that exist are backed up). */
export const stateBackupPaths = (
	sharedDir: string = PLATFORM_SHARED_DIR
): string[] => SHARED_RELEASE_ENTRIES.map((entry) => `${sharedDir}/${entry}`);

/** `restic forget` arguments for a kind. */
export const resticForgetArgs = (kind: BackupKind): string[] => [
	"forget",
	"--tag",
	kind,
	"--group-by",
	"tags",
	"--keep-daily",
	String(BACKUP_RETENTION.keepDaily),
	"--keep-weekly",
	String(BACKUP_RETENTION.keepWeekly),
	"--prune",
];

/** Mongo update recording a successful backup of `kind`. */
export const backupMetaUpdate = (kind: BackupKind, at: Date) => ({
	filter: { _id: PLATFORM_BACKUP_META_ID },
	update: { $set: { [`lastBackupAt.${kind}`]: at } },
});
