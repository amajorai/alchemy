import { z } from "zod";
import {
	BackupFetchParamsSchema,
	BackupUploadParamsSchema,
	BackupUploadResultSchema,
} from "./backups-offsite";
import { CrashReportSchema } from "./crashes";
import { FsSearchParamsSchema, FsSearchResultSchema } from "./file-search";
import { EgressStatusSchema, SnatStatusSchema } from "./fleet";
import {
	CapabilitySchema,
	DEFAULT_CONTAINER_CAP_ADD,
	DEFAULT_CONTAINER_PIDS_LIMIT,
} from "./games";
import { PlayersSnapshotSchema } from "./players";
import {
	SftpAuthParamsSchema,
	SftpAuthResultSchema,
	SftpRevokeParamsSchema,
	SftpRevokeResultSchema,
	SftpRuntimeSchema,
	SftpStatusSchema,
} from "./sftp";
import {
	WorldActivateParamsSchema,
	WorldDeleteParamsSchema,
	WorldImportParamsSchema,
	WorldListParamsSchema,
	WorldResetParamsSchema,
	WorldsResponseSchema,
} from "./worlds";

/**
 * Agent <-> control-plane tunnel protocol.
 *
 * The agent running on each game VM dials OUT to the control plane:
 *
 *   GET {CONTROL_PLANE_URL}/agent/v1/connect   (WebSocket upgrade)
 *   Authorization: Bearer <agent token>
 *   X-Server-Id: <game server id>
 *
 * so game VMs never expose a management port; only game ports are open on the
 * Hetzner Firewall and all management traffic rides the control plane's TLS.
 *
 * Every frame is a JSON text message matching `AgentToControlMessage` or
 * `ControlToAgentMessage`. RPCs are request/response correlated by `id`.
 * Binary payloads (file chunks) are base64 strings inside JSON.
 */

export const AGENT_PROTOCOL_VERSION = 1;
export const AGENT_CONNECT_PATH = "/agent/v1/connect";
/** Max raw bytes per file chunk carried over the tunnel. */
export const FILE_CHUNK_BYTES = 512 * 1024;
/** Lines of console scrollback the agent keeps in memory. */
export const CONSOLE_SCROLLBACK_LINES = 2000;
/** Heartbeat interval; control plane marks an agent offline after 3 missed beats. */
export const HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Optional capabilities an agent advertises in `hello.features` (agents
 * older than v2 send none). The control plane must not call an RPC whose
 * feature is missing; it answers 409 `agent_outdated` instead and the
 * next redeploy updates the agent.
 */
export const AGENT_FEATURES = [
	/** `players.list` RPC + `players` events. */
	"players",
	/** `fs.extract` pre-scans archives (zip-bomb guard). */
	"extract-guard",
	/** `fs.uploadBegin { streaming: true }` + `fs.uploadEnd { size }`. */
	"streaming-upload",
	/**
	 * v3 H9: `disk` events on threshold crossings, statfs-based disk stats,
	 * `backup.create { scheduleId }`, the backup free-space pre-check and
	 * `disk_full` refusals. The control plane only expects `disk` events
	 * (and backup rotation by `scheduleId`) from agents advertising it.
	 */
	"disk-events",
	/** v3 H3: every file-manager / players-list read runs as the game uid. */
	"owned-reads",
	/**
	 * v3 H2: the agent applies `GameRuntimeConfig.container` (cap-drop,
	 * no-new-privileges, pids/ulimits, tmpfs, `alchemy` network) and binds
	 * non-public ports to 127.0.0.1.
	 */
	"hardened-runtime",
	/**
	 * v4 F2: `backup.upload` (PUT a local backup to presigned S3 multipart
	 * part URLs) and `backup.fetch` (download a remote backup into the local
	 * backups dir so `backup.restore` can unpack it).
	 */
	"offsite-backups",
	/** v4 F8: `world.list` / `world.activate` / `world.reset` / `world.import`. */
	"worlds",
	/**
	 * v4 F9: the agent runs the SFTP server on `GameRuntimeConfig.sftp.port`
	 * (default SFTP_PORT 2022) when `sftp.enabled`, authenticates through the
	 * `sftp.auth` agent request and answers `sftp.status` / `sftp.revoke`.
	 */
	"sftp",
	/**
	 * v4 F4: the agent reports host health (`hello.egress`, `health` events
	 * on change): whether the alchemy-egress rules are installed and the
	 * SFTP listener state.
	 */
	"agent-health",
	/**
	 * v4: the agent may send `request` frames (agent -> control RPC, see
	 * {@link AgentRequestMethods}). It only does so when the control plane
	 * listed "agent-requests" in `welcome.controlFeatures`.
	 */
	"agent-requests",
	/**
	 * v6 M1: `host.prepareShutdown` / `host.cancelShutdown`. The control
	 * plane calls `host.prepareShutdown` before it deletes the VM
	 * (hibernate, destroy, plan change, full redeploy) so the game stops
	 * gracefully and the Volume is synced and unmounted cleanly.
	 */
	"prepare-shutdown",
	/**
	 * v7 P1: on the transition to `crashed`, the `state` event carries
	 * `crashReport` (the newest Minecraft `crash-reports/crash-*.txt` or JVM
	 * `hs_err_pid*.log` modified within CRASH_REPORT_MAX_AGE_MS, read as the
	 * game uid, at most CRASH_REPORT_MAX_BYTES). See `@alchemy/shared/crashes`.
	 */
	"crash-report",
	/** v7 P7: `fs.search` (name and content search, see `@alchemy/shared/file-search`). */
	"fs-search",
] as const;
export type AgentFeature = (typeof AGENT_FEATURES)[number];

/**
 * Capabilities of the control plane, sent in `welcome.controlFeatures`
 * (v4). Absent on pre-v4 control planes: agents must then not send
 * `request` frames (an old control plane closes the tunnel on an unknown
 * frame type).
 */
export const CONTROL_FEATURES = [
	/** The control plane answers agent `request` frames with `response` frames. */
	"agent-requests",
] as const;
export type ControlFeature = (typeof CONTROL_FEATURES)[number];

/** Whether a `welcome.controlFeatures` list (absent before v4) includes `feature`. */
export function hasControlFeature(
	features: readonly string[] | null | undefined,
	feature: ControlFeature
): boolean {
	return features?.includes(feature) ?? false;
}

/** Whether a `hello.features` list (absent on pre-v2 agents) includes `feature`. */
export function hasAgentFeature(
	features: readonly string[] | null | undefined,
	feature: AgentFeature
): boolean {
	return features?.includes(feature) ?? false;
}

// ---------------------------------------------------------------------------
// Tunnel limits (v3 H10)
// ---------------------------------------------------------------------------

/**
 * Max size of one agent -> control frame, except `rpc_result` frames
 * (see {@link AGENT_MAX_RPC_RESULT_BYTES}). The control plane drops larger
 * frames; sustained violation closes the tunnel with CLOSE_PROTOCOL.
 */
export const AGENT_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
/**
 * Max size of an `rpc_result` frame answering a pending call. Larger than
 * {@link AGENT_MAX_PAYLOAD_BYTES} because `fs.readText` returns up to
 * {@link TEXT_FILE_MAX_BYTES} of JSON-escaped text; an oversized result
 * fails that call with `too_large` instead of being parsed.
 */
export const AGENT_MAX_RPC_RESULT_BYTES = 8 * 1024 * 1024;
/** Max size of a file read or written as text (`fs.readText` / `fs.writeText`). */
export const TEXT_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** Per-connection token bucket: agent frames per second (burst = 2 s worth). */
export const AGENT_RATE_LIMIT_MESSAGES_PER_SECOND = 50;
/**
 * Per-connection token bucket: bytes per second (burst = 2 s worth).
 * `rpc_result` frames answering a pending call are not charged.
 */
export const AGENT_RATE_LIMIT_BYTES_PER_SECOND = 4 * 1024 * 1024;
/** Max console lines in one `console` event (the agent batches at this size). */
export const CONSOLE_EVENT_MAX_LINES = 500;
/** Console lines longer than this are truncated (not rejected). */
export const CONSOLE_LINE_MAX_CHARS = 4096;
/** Error messages / reasons longer than this are truncated. */
export const ERROR_MESSAGE_MAX_CHARS = 1024;
/** Names (agent version, feature names) longer than this are rejected. */
export const NAME_MAX_CHARS = 64;
/** Ids (server, RPC, backup, schedule) longer than this are rejected. */
export const ID_MAX_CHARS = 128;
/** RFC 1035 host name limit. */
export const HOSTNAME_MAX_CHARS = 253;
/** Max entries in one `fs.list` result. */
export const FS_LIST_MAX_ENTRIES = 100_000;
/** Max path length (Linux PATH_MAX) of a path relative to the data root. */
export const PATH_MAX_CHARS = 4096;
/** Max file name length (Linux NAME_MAX). */
export const FILE_NAME_MAX_CHARS = 255;

/** String schema that truncates (instead of rejecting) values over `max` chars. */
export function truncatedString(max: number) {
	return z
		.string()
		.transform((value) => (value.length > max ? value.slice(0, max) : value));
}

// ---------------------------------------------------------------------------
// Disk (v3 H9)
// ---------------------------------------------------------------------------

/** Disk usage thresholds (percent of the Volume) that raise a `disk` event. */
export const DISK_LEVELS = [85, 95, 98] as const;
export const DiskLevelSchema = z.union([
	z.literal(85),
	z.literal(95),
	z.literal(98),
]);
export type DiskLevel = z.infer<typeof DiskLevelSchema>;
/** At or above this usage the agent refuses uploads, extracts and backups with `disk_full`. */
export const DISK_FULL_PERCENT = 98;
/**
 * Hysteresis: after crossing level L upward, the level is only considered
 * cleared (and re-armed) once usage drops below `L - DISK_HYSTERESIS_PERCENT`.
 */
export const DISK_HYSTERESIS_PERCENT = 2;
/** Backups need `freeBytes >= max(lastBackupSize * this, Volume * BACKUP_MIN_FREE_RATIO)`. */
export const BACKUP_FREE_SPACE_FACTOR = 1.2;
export const BACKUP_MIN_FREE_RATIO = 0.1;
/** Recursive `du` runs at most this often (and on demand), under nice/ionice. */
export const DU_INTERVAL_MS = 30 * 60_000;

/**
 * `disk` agent event (feature "disk-events"): sent when usage crosses a
 * {@link DISK_LEVELS} threshold upward, and with the highest still-active
 * level (or `null` once all levels cleared) when it falls back below a
 * threshold minus the hysteresis. `usedPct` is 0-100 (one decimal).
 */
export const DiskEventSchema = z.object({
	event: z.literal("disk"),
	level: DiskLevelSchema.nullable(),
	usedPct: z.number().min(0).max(100),
});
export type DiskEvent = z.infer<typeof DiskEventSchema>;

/** The highest {@link DISK_LEVELS} threshold `usedPct` reaches, or null. */
export function diskLevelFor(usedPct: number): DiskLevel | null {
	let reached: DiskLevel | null = null;
	for (const level of DISK_LEVELS) {
		if (usedPct >= level) {
			reached = level;
		}
	}
	return reached;
}

// ---------------------------------------------------------------------------
// Agent-side limits (F7d)
// ---------------------------------------------------------------------------

/** `fs.extract`: max total uncompressed size of an archive. */
export const ARCHIVE_MAX_UNCOMPRESSED_BYTES = 50 * 1024 ** 3;
/** `fs.extract`: max number of entries in an archive. */
export const ARCHIVE_MAX_ENTRIES = 200_000;
/** `fs.extract`: uncompressed size must also fit in this share of free disk. */
export const ARCHIVE_FREE_DISK_RATIO = 0.9;
/** Stale `*.alchemy-upload-*` temp files are removed on startup and this often. */
export const UPLOAD_TEMP_SWEEP_INTERVAL_MS = 60 * 60_000;
/** Temp upload files older than this are stale (matches the agent's upload TTL). */
export const UPLOAD_TEMP_MAX_AGE_MS = 60 * 60_000;
/** Player list refresh while players are online (pushes `players` events on change). */
export const PLAYERS_POLL_INTERVAL_MS = 30_000;

// ---------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------

export const PowerStateSchema = z.enum([
	/** Container image being pulled / game files being installed. */
	"installing",
	"starting",
	"running",
	"stopping",
	"stopped",
	"crashed",
]);
export type PowerState = z.infer<typeof PowerStateSchema>;

export const StatsSchema = z.object({
	/** 0-100 * vcpu (e.g. 250 = 2.5 cores busy). */
	cpuPercent: z.number(),
	diskTotalBytes: z.number(),
	diskUsedBytes: z.number(),
	memoryBytes: z.number(),
	memoryLimitBytes: z.number(),
	netRxBytes: z.number(),
	netTxBytes: z.number(),
	players: z.object({ max: z.number(), online: z.number() }).nullable(),
	timestamp: z.number(),
	uptimeSeconds: z.number(),
});
export type Stats = z.infer<typeof StatsSchema>;

export const FileEntrySchema = z.object({
	/** True when the agent considers it safe to open in the text editor. */
	editable: z.boolean(),
	/** Octal permission string, e.g. "644". */
	mode: z.string().max(8),
	modifiedAt: z.number(),
	name: z.string().max(FILE_NAME_MAX_CHARS),
	/** Path relative to the data root, always using `/`, never starting with `/`. "" is the root. */
	path: z.string().max(PATH_MAX_CHARS),
	size: z.number(),
	type: z.enum(["file", "directory", "symlink"]),
});
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const BackupSchema = z.object({
	createdAt: z.number(),
	error: truncatedString(ERROR_MESSAGE_MAX_CHARS).optional(),
	id: z.string().max(ID_MAX_CHARS),
	name: z.string().max(100),
	/**
	 * Schedule that created the backup (v3 H9, `backup.create { scheduleId }`);
	 * rotation (`keepLast`) only deletes backups with the same id.
	 */
	scheduleId: z.string().max(ID_MAX_CHARS).optional(),
	/**
	 * v4 F2 (feature "offsite-backups"): hex sha256 of the archive, computed
	 * while it is written. Older agents omit it.
	 */
	sha256: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	sizeBytes: z.number(),
	status: z.enum(["creating", "ready", "failed", "restoring"]),
});
export type Backup = z.infer<typeof BackupSchema>;

export const RuntimePortSchema = z.object({
	/**
	 * v4 F13: logical name ("game", "rcon", or an extra port's label such as
	 * "Geyser (Bedrock)"). Informational; agents publish every port.
	 */
	name: z.string().max(NAME_MAX_CHARS).optional(),
	port: z.number(),
	protocol: z.enum(["tcp", "udp"]),
	/**
	 * v3 H2: false = published on 127.0.0.1 only (e.g. Minecraft RCON 25575).
	 * Defaults to true so configs from pre-v3 control planes keep every port
	 * public, as before.
	 */
	public: z.boolean().default(true),
});
export type RuntimePort = z.infer<typeof RuntimePortSchema>;

/**
 * Container hardening settings (v3 H2), applied by agents with feature
 * "hardened-runtime" (older agents ignore them). Defaults match the
 * catalog defaults, see `gameContainerLimits` in `@alchemy/shared/games`.
 */
export const ContainerSettingsSchema = z.object({
	/** Capabilities added back after `--cap-drop ALL`. */
	capAdd: z
		.array(CapabilitySchema)
		.max(32)
		.default(() => [...DEFAULT_CONTAINER_CAP_ADD]),
	/** `--pids-limit`. */
	pidsLimit: z
		.number()
		.int()
		.min(64)
		.max(65_536)
		.default(DEFAULT_CONTAINER_PIDS_LIMIT),
});
export type ContainerSettings = z.infer<typeof ContainerSettingsSchema>;

/**
 * v3 H2/H4: the user-defined Docker bridge network every game container joins
 * (agents with feature "hardened-runtime" create it when missing, with
 * inter-container communication disabled). Host egress rules (nftables in
 * the DOCKER-USER chain) match its Linux bridge interface by name.
 */
export const GAME_NETWORK_NAME = "alchemy";
/** Linux interface name of the {@link GAME_NETWORK_NAME} bridge. */
export const GAME_NETWORK_BRIDGE_INTERFACE = "alchemy0";
/** IPv4 subnet of the {@link GAME_NETWORK_NAME} bridge (same wherever it is created). */
export const GAME_NETWORK_SUBNET = "172.30.0.0/16";

/** Container/game runtime configuration pushed by the control plane. */
export const GameRuntimeConfigSchema = z.object({
	autoStart: z.boolean(),
	/** v3 H2 hardening settings; filled with defaults when absent. */
	container: ContainerSettingsSchema.default(() => ({
		capAdd: [...DEFAULT_CONTAINER_CAP_ADD],
		pidsLimit: DEFAULT_CONTAINER_PIDS_LIMIT,
	})),
	cpuLimit: z.number(),
	dataMountPath: z.string(),
	env: z.record(z.string(), z.string()),
	fileOwner: z.string(),
	gameId: z.string(),
	image: z.string(),
	memoryLimitMb: z.number(),
	ports: z.array(RuntimePortSchema),
	query: z.enum(["minecraft", "a2s", "none"]),
	queryPort: z.number().optional(),
	/**
	 * v4 F9 (feature "sftp"): SFTP server settings; absent = disabled.
	 * Older agents ignore it.
	 */
	sftp: SftpRuntimeSchema.optional(),
	startedPattern: z.string(),
	stopCommand: z.string(),
});
export type GameRuntimeConfig = z.infer<typeof GameRuntimeConfigSchema>;

// ---------------------------------------------------------------------------
// RPC methods (control plane -> agent)
// ---------------------------------------------------------------------------

const Empty = z.object({});
const PathParam = z.object({ path: z.string() });
const Ok = z.object({ ok: z.literal(true) });

/** Why the control plane is about to delete the VM (v6 M1). */
export const PrepareShutdownReasonSchema = z.enum([
	"hibernate",
	"destroy",
	"plan_change",
	"redeploy",
]);
export type PrepareShutdownReason = z.infer<typeof PrepareShutdownReasonSchema>;

/** Control-plane timeout of `host.prepareShutdown` (graceful stop + sync + umount). */
export const PREPARE_SHUTDOWN_TIMEOUT_MS = 3 * 60_000;

/**
 * v6 M1 `host.prepareShutdown` result. Every step is best effort and
 * reported; the control plane deletes the VM either way (a failed or
 * timed-out call is logged on the job and the job continues as before v6).
 */
export const PrepareShutdownResultSchema = z.object({
	durationMs: z.number().int().min(0),
	ok: z.literal(true),
	/** The game was running and was stopped gracefully (false: already stopped). */
	stoppedGame: z.boolean(),
	/** `sync` of the data filesystem completed. */
	synced: z.boolean(),
	/**
	 * The filesystem holding the data dir was unmounted. False when
	 * `unmount` was false, the data dir is not a separate mount (process
	 * runtime, dev) or umount failed (the reason is in the agent log).
	 */
	unmounted: z.boolean(),
});
export type PrepareShutdownResult = z.infer<typeof PrepareShutdownResultSchema>;

export const RpcMethods = {
	"backup.create": {
		params: z.object({
			name: z.string().min(1).max(100),
			/**
			 * v3 H9 (feature "disk-events"): stored in the backup metadata and
			 * echoed in `Backup.scheduleId`. Older agents ignore it.
			 */
			scheduleId: z.string().min(1).max(ID_MAX_CHARS).optional(),
		}),
		result: BackupSchema,
	},
	"backup.delete": { params: z.object({ id: z.string() }), result: Ok },
	/**
	 * v4 F2 (feature "offsite-backups"): download a remote backup (presigned
	 * GET) into the local backups dir; see `@alchemy/shared/backups-offsite`.
	 */
	"backup.fetch": { params: BackupFetchParamsSchema, result: BackupSchema },

	"backup.list": {
		params: Empty,
		result: z.object({ backups: z.array(BackupSchema).max(1000) }),
	},
	"backup.restore": { params: z.object({ id: z.string() }), result: Ok },
	/**
	 * v4 F2 (feature "offsite-backups"): PUT parts of a local backup to
	 * presigned UploadPart URLs and return their ETags.
	 */
	"backup.upload": {
		params: BackupUploadParamsSchema,
		result: BackupUploadResultSchema,
	},
	/** Replace the runtime config (env vars etc.); agent recreates the container on next start. */
	"config.apply": {
		params: z.object({
			config: GameRuntimeConfigSchema,
			restart: z.boolean().default(false),
		}),
		result: Ok,
	},
	/** Write a line to the game's stdin. */
	"console.command": {
		params: z.object({ command: z.string().min(1).max(4096) }),
		result: Ok,
	},
	"console.history": {
		params: z.object({ lines: z.number().int().min(1).max(5000).default(500) }),
		result: z.object({
			lines: z.array(truncatedString(CONSOLE_LINE_MAX_CHARS)).max(5000),
		}),
	},
	"fs.chmod": {
		params: z.object({
			mode: z.string().regex(/^[0-7]{3,4}$/),
			path: z.string(),
		}),
		result: Ok,
	},
	/** Compress paths into a .tar.gz or .zip archive at `destination`. */
	"fs.compress": {
		params: z.object({
			destination: z.string(),
			paths: z.array(z.string()).min(1),
		}),
		result: Ok,
	},
	"fs.copy": {
		params: z.object({ from: z.string(), to: z.string() }),
		result: Ok,
	},
	"fs.delete": {
		params: z.object({ paths: z.array(z.string()).min(1) }),
		result: Ok,
	},
	/** Extract a .zip / .tar / .tar.gz / .tgz archive into `destination` directory. */
	"fs.extract": {
		params: z.object({ destination: z.string(), path: z.string() }),
		result: Ok,
	},

	"fs.list": {
		params: PathParam,
		result: z.object({
			entries: z.array(FileEntrySchema).max(FS_LIST_MAX_ENTRIES),
		}),
	},
	"fs.mkdir": { params: PathParam, result: Ok },
	/** Download a URL directly onto the VM (fast path for mods/maps/modpacks). */
	"fs.pull": {
		params: z.object({ path: z.string(), url: z.string().url() }),
		result: Ok,
	},
	/** Read a byte range, base64 encoded. Used to stream downloads. */
	"fs.readChunk": {
		params: z.object({
			length: z.number().int().min(1).max(FILE_CHUNK_BYTES),
			offset: z.number().int().min(0),
			path: z.string(),
		}),
		result: z.object({
			bytesRead: z.number(),
			data: z.string(),
			eof: z.boolean(),
			size: z.number(),
		}),
	},
	/** Read a UTF-8 text file (max TEXT_FILE_MAX_BYTES). */
	"fs.readText": {
		params: PathParam,
		result: z.object({ content: z.string(), size: z.number() }),
	},
	"fs.rename": {
		params: z.object({ from: z.string(), to: z.string() }),
		result: Ok,
	},
	/**
	 * v7 P7 (feature "fs-search"): walk `root` as the game uid, matching
	 * base names and/or literal content. Bounded by FILE_SEARCH_MAX_ENTRIES
	 * and FILE_SEARCH_TIME_BUDGET_MS (`truncated`); never follows symlinks.
	 */
	"fs.search": { params: FsSearchParamsSchema, result: FsSearchResultSchema },
	"fs.stat": { params: PathParam, result: FileEntrySchema },
	"fs.uploadAbort": { params: z.object({ uploadId: z.string() }), result: Ok },
	/**
	 * Begin an upload; truncates/creates `path.alchemy-upload-<id>` temp file.
	 * `streaming: true` (F7a, feature "streaming-upload"): the size is not
	 * known up front — `size` is then the maximum accepted bytes (no
	 * preallocation) and `fs.uploadEnd` carries the final size.
	 */
	"fs.uploadBegin": {
		params: z.object({
			path: z.string(),
			size: z.number().int().min(0),
			streaming: z.boolean().default(false),
		}),
		result: z.object({ uploadId: z.string() }),
	},
	"fs.uploadChunk": {
		params: z.object({
			data: z.string(),
			offset: z.number().int().min(0),
			uploadId: z.string(),
		}),
		result: Ok,
	},
	/** Atomically move the temp file into place and chown it to the game user. */
	"fs.uploadEnd": {
		params: z.object({
			/** Required for streaming uploads: final byte count ([0, size) must be fully written). */
			size: z.number().int().min(0).optional(),
			uploadId: z.string(),
		}),
		result: Ok,
	},
	"fs.writeText": {
		params: z.object({ content: z.string(), path: z.string() }),
		result: Ok,
	},
	/** Wipe the container (optionally the data dir) and reinstall from the image. */
	"game.reinstall": {
		params: z.object({ wipeData: z.boolean().default(false) }),
		result: Ok,
	},
	/**
	 * v6 M1 (feature "prepare-shutdown"): undo `host.prepareShutdown` when
	 * the VM is not deleted after all (the job failed before the delete).
	 * Remounts the data dir and leaves the game stopped; the agent accepts
	 * mutating RPCs again.
	 */
	"host.cancelShutdown": {
		params: Empty,
		result: z.object({ ok: z.literal(true), remounted: z.boolean() }),
	},
	/**
	 * v6 M1 (feature "prepare-shutdown"): the VM is about to be deleted.
	 * The agent stops the game gracefully (as `power.stop`), stops crash
	 * restarts and timers (players poll, du, backups), runs `sync`, and
	 * with `unmount` (default) unmounts the filesystem holding the data
	 * dir. Until `host.cancelShutdown` it answers every other mutating RPC
	 * (power.*, fs writes, backups, worlds, config.apply, game.reinstall)
	 * with `busy`; reads, `status.get` and `console.history` still work.
	 * Idempotent: a second call returns the same shape without redoing
	 * finished steps.
	 */
	"host.prepareShutdown": {
		params: z.object({
			reason: PrepareShutdownReasonSchema,
			unmount: z.boolean().default(true),
		}),
		result: PrepareShutdownResultSchema,
	},
	/** Online players (see `@alchemy/shared/players`). Requires feature "players". */
	"players.list": { params: Empty, result: PlayersSnapshotSchema },
	"power.kill": { params: Empty, result: Ok },
	"power.restart": { params: Empty, result: Ok },
	"power.start": { params: Empty, result: Ok },
	"power.stop": { params: Empty, result: Ok },
	/** v4 F9 (feature "sftp"): close SFTP sessions (membership or credential change). */
	"sftp.revoke": {
		params: SftpRevokeParamsSchema,
		result: SftpRevokeResultSchema,
	},
	/** v4 F9 (feature "sftp"): listener state and host key fingerprint. */
	"sftp.status": { params: Empty, result: SftpStatusSchema },
	"status.get": {
		params: Empty,
		result: z.object({
			config: GameRuntimeConfigSchema.nullable(),
			state: PowerStateSchema,
			stats: StatsSchema.nullable(),
		}),
	},
	/** v4 F8 (feature "worlds"): see `@alchemy/shared/worlds`. Game must be stopped. */
	"world.activate": {
		params: WorldActivateParamsSchema,
		result: WorldsResponseSchema,
	},
	/** v4 F8 (feature "worlds"): remove a non-active world. */
	"world.delete": {
		params: WorldDeleteParamsSchema,
		result: WorldsResponseSchema,
	},
	/** v4 F8 (feature "worlds"): import an archive/dir as a new world. Game must be stopped when `activate`. */
	"world.import": {
		params: WorldImportParamsSchema,
		result: WorldsResponseSchema,
	},
	/** v4 F8 (feature "worlds"). */
	"world.list": { params: WorldListParamsSchema, result: WorldsResponseSchema },
	/** v4 F8 (feature "worlds"): delete a world so it regenerates. Game must be stopped. */
	"world.reset": {
		params: WorldResetParamsSchema,
		result: WorldsResponseSchema,
	},
} as const;

export type RpcMethod = keyof typeof RpcMethods;

/**
 * Methods an agent with feature `feature` answers; the control plane must
 * check `hasAgentFeature` before calling them (`409 agent_outdated`).
 */
export const RPC_METHOD_FEATURES = {
	"backup.fetch": "offsite-backups",
	"backup.upload": "offsite-backups",
	"fs.search": "fs-search",
	"host.cancelShutdown": "prepare-shutdown",
	"host.prepareShutdown": "prepare-shutdown",
	"players.list": "players",
	"sftp.revoke": "sftp",
	"sftp.status": "sftp",
	"world.activate": "worlds",
	"world.delete": "worlds",
	"world.import": "worlds",
	"world.list": "worlds",
	"world.reset": "worlds",
} as const satisfies Partial<Record<RpcMethod, AgentFeature>>;
/** RPC methods that only agents advertising a feature implement. */
export type FeatureGatedRpcMethod = keyof typeof RPC_METHOD_FEATURES;

// ---------------------------------------------------------------------------
// Agent requests (agent -> control plane, v4; feature "agent-requests")
// ---------------------------------------------------------------------------

/**
 * Requests the agent makes to the control plane over the tunnel: frame
 * `{type: "request", id, method, params}` answered by
 * `{type: "response", id, ok, result?, error?}`. Only sent when the
 * control plane advertised "agent-requests" in `welcome.controlFeatures`.
 * The control plane rate-limits them per connection and answers unknown
 * methods with `unsupported`.
 */
export const AgentRequestMethods = {
	/** v4 F9: verify an SFTP login (see `@alchemy/shared/sftp`). */
	"sftp.auth": { params: SftpAuthParamsSchema, result: SftpAuthResultSchema },
} as const;
export type AgentRequestMethod = keyof typeof AgentRequestMethods;
export type AgentRequestParams<M extends AgentRequestMethod> = z.input<
	(typeof AgentRequestMethods)[M]["params"]
>;
export type AgentRequestResult<M extends AgentRequestMethod> = z.infer<
	(typeof AgentRequestMethods)[M]["result"]
>;
/** The agent gives up waiting for a `response` after this. */
export const AGENT_REQUEST_TIMEOUT_MS = 10_000;
/** Max agent requests in flight per tunnel (more are rejected locally). */
export const AGENT_MAX_PENDING_REQUESTS = 16;
export type RpcParams<M extends RpcMethod> = z.input<
	(typeof RpcMethods)[M]["params"]
>;
export type RpcResult<M extends RpcMethod> = z.infer<
	(typeof RpcMethods)[M]["result"]
>;

export const RpcErrorCodeSchema = z.enum([
	"not_found",
	"invalid_path",
	"invalid_params",
	"already_exists",
	"too_large",
	/** v3 H9: the Volume is at or above DISK_FULL_PERCENT; uploads, extracts and backups are refused. */
	"disk_full",
	"busy",
	"not_running",
	"unsupported",
	"internal",
	"timeout",
	"agent_offline",
]);
export type RpcErrorCode = z.infer<typeof RpcErrorCodeSchema>;

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

export const ControlToAgentMessageSchema = z.discriminatedUnion("type", [
	z.object({
		id: z.string(),
		method: z.string(),
		params: z.unknown(),
		type: z.literal("rpc"),
	}),
	/** Sent right after the tunnel opens; contains the authoritative runtime config. */
	z.object({
		config: GameRuntimeConfigSchema,
		/** v4: CONTROL_FEATURES of this control plane; absent before v4. */
		controlFeatures: z.array(z.string().max(NAME_MAX_CHARS)).max(64).optional(),
		protocolVersion: z.number(),
		type: z.literal("welcome"),
	}),
	z.object({ ts: z.number(), type: z.literal("ping") }),
	/** v4: answer to an agent `request` frame. */
	z.object({
		error: z
			.object({
				code: RpcErrorCodeSchema,
				message: truncatedString(ERROR_MESSAGE_MAX_CHARS),
			})
			.optional(),
		id: z.string().max(ID_MAX_CHARS),
		ok: z.boolean(),
		result: z.unknown().optional(),
		type: z.literal("response"),
	}),
]);
export type ControlToAgentMessage = z.infer<typeof ControlToAgentMessageSchema>;

/** Minimum spacing of `health` events (changes inside the window are coalesced). */
export const HEALTH_EVENT_MIN_INTERVAL_MS = 60_000;
/** How often the agent re-checks the egress rules (the alchemy-egress timer runs every 5 min). */
export const EGRESS_CHECK_INTERVAL_MS = 5 * 60_000;

export const AgentHealthEventSchema = z.object({
	egress: EgressStatusSchema,
	event: z.literal("health"),
	/** Null when the agent has no SFTP support enabled. */
	sftp: SftpStatusSchema.nullable(),
	/** v6 H1: SNAT of game egress to the Floating IP (absent from older agents). */
	snat: SnatStatusSchema.optional(),
});
export type AgentHealthEvent = z.infer<typeof AgentHealthEventSchema>;

export const AgentEventSchema = z.discriminatedUnion("event", [
	z.object({
		event: z.literal("console"),
		lines: z
			.array(truncatedString(CONSOLE_LINE_MAX_CHARS))
			.max(CONSOLE_EVENT_MAX_LINES),
	}),
	z.object({
		/**
		 * v7 P1 (feature "crash-report"): only on the transition to
		 * `crashed`, when a fresh crash report file exists.
		 */
		crashReport: CrashReportSchema.optional(),
		event: z.literal("state"),
		reason: truncatedString(ERROR_MESSAGE_MAX_CHARS).optional(),
		state: PowerStateSchema,
	}),
	z.object({ event: z.literal("stats"), stats: StatsSchema }),
	z.object({
		event: z.literal("install"),
		message: truncatedString(ERROR_MESSAGE_MAX_CHARS),
		progress: z.number().min(0).max(1),
	}),
	z.object({ backup: BackupSchema, event: z.literal("backup") }),
	/** No players online for `idleSeconds`; control plane may hibernate the server. */
	z.object({ event: z.literal("idle"), idleSeconds: z.number() }),
	/** Player list changed (sent at most every PLAYERS_POLL_INTERVAL_MS). Requires feature "players". */
	z.object({ event: z.literal("players"), players: PlayersSnapshotSchema }),
	/** Disk threshold crossed (v3 H9). Requires feature "disk-events". */
	DiskEventSchema,
	/**
	 * v4 F4/F9 (feature "agent-health"): host health, sent after `hello`
	 * when it changes and at most every {@link HEALTH_EVENT_MIN_INTERVAL_MS}.
	 */
	AgentHealthEventSchema,
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const AgentToControlMessageSchema = z.discriminatedUnion("type", [
	z.object({
		agentVersion: z.string().max(NAME_MAX_CHARS),
		/**
		 * v4 F4: content hash of the agent bundle (`process.env.AGENT_BUILD_ID`
		 * baked in by packages/infra); absent on older or unbundled (dev) agents.
		 */
		buildId: z.string().max(NAME_MAX_CHARS).optional(),
		/** v4 F4 (feature "agent-health"): egress rules state at connect time. */
		egress: EgressStatusSchema.optional(),
		/**
		 * Capabilities (AGENT_FEATURES); absent on pre-v2 agents. Unknown
		 * names are kept (newer agents), see {@link hasAgentFeature}.
		 */
		features: z.array(z.string().max(NAME_MAX_CHARS)).max(64).optional(),
		hostname: z.string().max(HOSTNAME_MAX_CHARS),
		protocolVersion: z.number(),
		publicIpv4: z.ipv4().nullable(),
		publicIpv6: z.ipv6().nullable(),
		serverId: z.string().max(ID_MAX_CHARS),
		/** v6 H1: SNAT state at connect time (absent from older agents). */
		snat: SnatStatusSchema.optional(),
		state: PowerStateSchema,
		type: z.literal("hello"),
	}),
	z.object({
		error: z
			.object({
				code: RpcErrorCodeSchema,
				message: truncatedString(ERROR_MESSAGE_MAX_CHARS),
			})
			.optional(),
		id: z.string().max(ID_MAX_CHARS),
		ok: z.boolean(),
		result: z.unknown().optional(),
		type: z.literal("rpc_result"),
	}),
	z.object({
		payload: AgentEventSchema,
		ts: z.number(),
		type: z.literal("event"),
	}),
	z.object({ ts: z.number(), type: z.literal("pong") }),
	/** v4: agent -> control request ({@link AgentRequestMethods}); feature "agent-requests". */
	z.object({
		id: z.string().max(ID_MAX_CHARS),
		method: z.string().max(NAME_MAX_CHARS),
		params: z.unknown(),
		type: z.literal("request"),
	}),
]);
export type AgentToControlMessage = z.infer<typeof AgentToControlMessageSchema>;
