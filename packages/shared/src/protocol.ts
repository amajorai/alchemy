import { z } from "zod";

import { PlayersSnapshotSchema } from "./players";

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
] as const;
export type AgentFeature = (typeof AGENT_FEATURES)[number];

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
	mode: z.string(),
	modifiedAt: z.number(),
	name: z.string(),
	/** Path relative to the data root, always using `/`, never starting with `/`. "" is the root. */
	path: z.string(),
	size: z.number(),
	type: z.enum(["file", "directory", "symlink"]),
});
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const BackupSchema = z.object({
	createdAt: z.number(),
	error: z.string().optional(),
	id: z.string(),
	name: z.string(),
	sizeBytes: z.number(),
	status: z.enum(["creating", "ready", "failed", "restoring"]),
});
export type Backup = z.infer<typeof BackupSchema>;

/** Container/game runtime configuration pushed by the control plane. */
export const GameRuntimeConfigSchema = z.object({
	autoStart: z.boolean(),
	cpuLimit: z.number(),
	dataMountPath: z.string(),
	env: z.record(z.string(), z.string()),
	fileOwner: z.string(),
	gameId: z.string(),
	image: z.string(),
	memoryLimitMb: z.number(),
	ports: z.array(
		z.object({ port: z.number(), protocol: z.enum(["tcp", "udp"]) })
	),
	query: z.enum(["minecraft", "a2s", "none"]),
	queryPort: z.number().optional(),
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

export const RpcMethods = {
	"backup.create": {
		params: z.object({ name: z.string().min(1).max(100) }),
		result: BackupSchema,
	},
	"backup.delete": { params: z.object({ id: z.string() }), result: Ok },

	"backup.list": {
		params: Empty,
		result: z.object({ backups: z.array(BackupSchema) }),
	},
	"backup.restore": { params: z.object({ id: z.string() }), result: Ok },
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
		result: z.object({ lines: z.array(z.string()) }),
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
		result: z.object({ entries: z.array(FileEntrySchema) }),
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
	/** Read a UTF-8 text file (max 5 MiB). */
	"fs.readText": {
		params: PathParam,
		result: z.object({ content: z.string(), size: z.number() }),
	},
	"fs.rename": {
		params: z.object({ from: z.string(), to: z.string() }),
		result: Ok,
	},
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
	/** Online players (see `@alchemy/shared/players`). Requires feature "players". */
	"players.list": { params: Empty, result: PlayersSnapshotSchema },
	"power.kill": { params: Empty, result: Ok },
	"power.restart": { params: Empty, result: Ok },
	"power.start": { params: Empty, result: Ok },
	"power.stop": { params: Empty, result: Ok },
	"status.get": {
		params: Empty,
		result: z.object({
			config: GameRuntimeConfigSchema.nullable(),
			state: PowerStateSchema,
			stats: StatsSchema.nullable(),
		}),
	},
} as const;

export type RpcMethod = keyof typeof RpcMethods;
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
		protocolVersion: z.number(),
		type: z.literal("welcome"),
	}),
	z.object({ ts: z.number(), type: z.literal("ping") }),
]);
export type ControlToAgentMessage = z.infer<typeof ControlToAgentMessageSchema>;

export const AgentEventSchema = z.discriminatedUnion("event", [
	z.object({ event: z.literal("console"), lines: z.array(z.string()) }),
	z.object({
		event: z.literal("state"),
		reason: z.string().optional(),
		state: PowerStateSchema,
	}),
	z.object({ event: z.literal("stats"), stats: StatsSchema }),
	z.object({
		event: z.literal("install"),
		message: z.string(),
		progress: z.number().min(0).max(1),
	}),
	z.object({ backup: BackupSchema, event: z.literal("backup") }),
	/** No players online for `idleSeconds`; control plane may hibernate the server. */
	z.object({ event: z.literal("idle"), idleSeconds: z.number() }),
	/** Player list changed (sent at most every PLAYERS_POLL_INTERVAL_MS). Requires feature "players". */
	z.object({ event: z.literal("players"), players: PlayersSnapshotSchema }),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const AgentToControlMessageSchema = z.discriminatedUnion("type", [
	z.object({
		agentVersion: z.string(),
		/** Capabilities (AGENT_FEATURES); absent on pre-v2 agents. */
		features: z.array(z.string()).optional(),
		hostname: z.string(),
		protocolVersion: z.number(),
		publicIpv4: z.string().nullable(),
		publicIpv6: z.string().nullable(),
		serverId: z.string(),
		state: PowerStateSchema,
		type: z.literal("hello"),
	}),
	z.object({
		error: z
			.object({ code: RpcErrorCodeSchema, message: z.string() })
			.optional(),
		id: z.string(),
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
]);
export type AgentToControlMessage = z.infer<typeof AgentToControlMessageSchema>;
