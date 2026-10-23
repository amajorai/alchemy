import { z } from "zod";

import { GameIdSchema } from "./games";
import { LocationIdSchema, PlanIdSchema } from "./plans";
import {
	BackupSchema,
	FileEntrySchema,
	PowerStateSchema,
	StatsSchema,
} from "./protocol";

/**
 * Public REST + WebSocket contract between the browser / native / extension
 * clients and the Hono API server (`apps/server`). All routes are under
 * `${SERVER_URL}/api` and authenticated with the Better Auth session cookie
 * (`credentials: "include"`) or `Authorization: Bearer` (native app).
 *
 *   GET    /api/catalog                         -> CatalogResponse
 *   GET    /api/servers                         -> { servers: GameServerDto[] }
 *   POST   /api/servers          CreateServerInput -> CreateServerResponse
 *   GET    /api/servers/:id                     -> GameServerDto
 *   PATCH  /api/servers/:id      UpdateServerInput -> GameServerDto
 *   DELETE /api/servers/:id                     -> GameServerDto   (cancels billing, destroys infra)
 *   POST   /api/servers/:id/power { action }    -> { ok: true }
 *   POST   /api/servers/:id/hibernate           -> GameServerDto
 *   POST   /api/servers/:id/wake                -> GameServerDto
 *   POST   /api/servers/:id/reinstall { wipeData } -> { ok: true }
 *   POST   /api/servers/:id/command { command } -> { ok: true }
 *   GET    /api/servers/:id/console?lines=500   -> { lines: string[] }
 *   GET    /api/servers/:id/stats               -> { state, stats }
 *   GET    /api/servers/:id/jobs                -> { jobs: ProvisionJobDto[] }
 *
 *   GET    /api/servers/:id/files?path=          -> { entries: FileEntry[] }
 *   GET    /api/servers/:id/files/content?path=  -> { content, size }
 *   PUT    /api/servers/:id/files/content { path, content } -> { ok }
 *   POST   /api/servers/:id/files/mkdir { path } -> { ok }
 *   POST   /api/servers/:id/files/rename { from, to } -> { ok }
 *   POST   /api/servers/:id/files/copy { from, to } -> { ok }
 *   POST   /api/servers/:id/files/delete { paths } -> { ok }
 *   POST   /api/servers/:id/files/chmod { path, mode } -> { ok }
 *   POST   /api/servers/:id/files/compress { paths, destination } -> { ok }
 *   POST   /api/servers/:id/files/extract { path, destination } -> { ok }
 *   POST   /api/servers/:id/files/pull { url, path } -> { ok }
 *   POST   /api/servers/:id/files/upload?path=<dir>   multipart/form-data, field "files" (many) -> { ok, uploaded: string[] }
 *   GET    /api/servers/:id/files/download?path=  -> raw file stream (Content-Disposition: attachment)
 *
 *   GET    /api/servers/:id/backups              -> { backups: Backup[] }
 *   POST   /api/servers/:id/backups { name }     -> Backup
 *   POST   /api/servers/:id/backups/:backupId/restore -> { ok }
 *   DELETE /api/servers/:id/backups/:backupId    -> { ok }
 *
 *   POST   /api/servers/:id/ai                   -> AI SDK UI message stream (server-admin assistant)
 *   GET    /api/servers/:id/ws                   -> WebSocket, frames: ServerSocketMessage (server -> client),
 *                                                   ClientSocketMessage (client -> server)
 *
 * Errors: non-2xx with body `ApiError`.
 */

export const ServerStatusSchema = z.enum([
	/** Created, waiting for the Polar checkout to complete. */
	"pending_payment",
	/** Paid; a provision job is queued. */
	"queued",
	/** Alchemy deploy running (Hetzner Server/Volume/Firewall being created). */
	"provisioning",
	/** VM up, agent connected, game installing. */
	"installing",
	/** VM up and agent connected (game power state is separate). */
	"active",
	/** Alchemy is tearing the VM down but keeping the Volume (serverless scale-to-zero). */
	"hibernating",
	/** Only the Volume (and IP) exist; costs almost nothing. */
	"hibernated",
	/** Re-creating the VM from the hibernated Volume. */
	"waking",
	/** VM should be up but agent has missed heartbeats. */
	"unreachable",
	/** Subscription lapsed; VM hibernated and locked. */
	"suspended",
	"deleting",
	"deleted",
	"error",
]);
export type ServerStatus = z.infer<typeof ServerStatusSchema>;

export const GameServerDtoSchema = z.object({
	agentConnected: z.boolean(),
	autoHibernate: z.object({
		enabled: z.boolean(),
		idleMinutes: z.number().int().min(5).max(1440),
	}),
	billing: z.object({
		currentPeriodEnd: z.string().nullable(),
		mode: z.enum(["subscription", "usage", "free"]),
		subscriptionId: z.string().nullable(),
	}),
	/** Public address players connect to, e.g. "mc-abc123.play.example.com:25565" or "1.2.3.4:25565". */
	connectAddress: z.string().nullable(),
	createdAt: z.string(),
	gameId: GameIdSchema,
	hostname: z.string().nullable(),
	id: z.string(),
	ipv4: z.string().nullable(),
	ipv6: z.string().nullable(),
	lastSeenAt: z.string().nullable(),
	location: LocationIdSchema,
	name: z.string(),
	planId: PlanIdSchema,
	powerState: PowerStateSchema.nullable(),
	/** DNS-safe short id, also the Alchemy stage suffix (`gs-<slug>`). */
	slug: z.string(),
	status: ServerStatusSchema,
	statusMessage: z.string().nullable(),
	updatedAt: z.string(),
	/** User overrides for game variables. Secret values are masked as "••••••". */
	variables: z.record(z.string(), z.string()),
});
export type GameServerDto = z.infer<typeof GameServerDtoSchema>;

export const CreateServerInputSchema = z.object({
	gameId: GameIdSchema,
	location: LocationIdSchema,
	name: z.string().trim().min(2).max(48),
	planId: PlanIdSchema,
	variables: z.record(z.string(), z.string()).default({}),
});
export type CreateServerInput = z.infer<typeof CreateServerInputSchema>;

export const CreateServerResponseSchema = z.object({
	/** Polar checkout URL to redirect to; null when billing is disabled (server is queued immediately). */
	checkoutUrl: z.string().nullable(),
	server: GameServerDtoSchema,
});
export type CreateServerResponse = z.infer<typeof CreateServerResponseSchema>;

export const UpdateServerInputSchema = z.object({
	autoHibernate: z
		.object({
			enabled: z.boolean(),
			idleMinutes: z.number().int().min(5).max(1440),
		})
		.optional(),
	name: z.string().trim().min(2).max(48).optional(),
	variables: z.record(z.string(), z.string()).optional(),
});
export type UpdateServerInput = z.infer<typeof UpdateServerInputSchema>;

export const PowerActionSchema = z.enum(["start", "stop", "restart", "kill"]);
export type PowerAction = z.infer<typeof PowerActionSchema>;

export const ProvisionActionSchema = z.enum([
	"deploy",
	"hibernate",
	"wake",
	"destroy",
	"redeploy",
]);
export type ProvisionAction = z.infer<typeof ProvisionActionSchema>;

export const ProvisionJobDtoSchema = z.object({
	action: ProvisionActionSchema,
	attempts: z.number(),
	createdAt: z.string(),
	error: z.string().nullable(),
	finishedAt: z.string().nullable(),
	id: z.string(),
	log: z.string(),
	serverId: z.string(),
	startedAt: z.string().nullable(),
	status: z.enum(["queued", "running", "succeeded", "failed", "canceled"]),
});
export type ProvisionJobDto = z.infer<typeof ProvisionJobDtoSchema>;

export const ApiErrorSchema = z.object({
	error: z.object({
		code: z.string(),
		details: z.unknown().optional(),
		message: z.string(),
	}),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/** Server -> browser frames on /api/servers/:id/ws. */
export const ServerSocketMessageSchema = z.discriminatedUnion("type", [
	/** Sent once on connect. */
	z.object({
		consoleLines: z.array(z.string()),
		server: GameServerDtoSchema,
		stats: StatsSchema.nullable(),
		type: z.literal("init"),
	}),
	z.object({ lines: z.array(z.string()), type: z.literal("console") }),
	z.object({ stats: StatsSchema, type: z.literal("stats") }),
	z.object({ state: PowerStateSchema, type: z.literal("power") }),
	z.object({ server: GameServerDtoSchema, type: z.literal("server") }),
	z.object({
		message: z.string(),
		progress: z.number(),
		type: z.literal("install"),
	}),
	z.object({
		jobId: z.string(),
		logAppend: z.string(),
		status: z.string(),
		type: z.literal("job"),
	}),
	z.object({ backup: BackupSchema, type: z.literal("backup") }),
	z.object({ message: z.string(), type: z.literal("error") }),
]);
export type ServerSocketMessage = z.infer<typeof ServerSocketMessageSchema>;

/** Browser -> server frames. */
export const ClientSocketMessageSchema = z.discriminatedUnion("type", [
	z.object({
		command: z.string().min(1).max(4096),
		type: z.literal("command"),
	}),
	z.object({ action: PowerActionSchema, type: z.literal("power") }),
	z.object({ type: z.literal("ping") }),
]);
export type ClientSocketMessage = z.infer<typeof ClientSocketMessageSchema>;

export const FileListResponseSchema = z.object({
	entries: z.array(FileEntrySchema),
});

/**
 * Environment contract between the API server's provisioner and the
 * per-game-server Alchemy stack (`packages/infra/src/game-server.ts`).
 * The provisioner runs:
 *
 *   alchemy deploy  packages/infra/src/game-server.ts --stage gs-<slug> --yes --no-input
 *   alchemy destroy packages/infra/src/game-server.ts --stage gs-<slug> --yes --no-input
 *
 * with these variables set (plus HCLOUD_TOKEN, CI=true).
 */
export const GameServerStackEnvSchema = z.object({
	/** Plain agent token; the control plane stores only its sha256. */
	GS_AGENT_TOKEN: z.string().min(32),
	/** Public base URL of the API server the agent dials (https://api.example.com). */
	GS_CONTROL_PLANE_URL: z.string().url(),
	/** Optional Hetzner DNS zone name for `<slug>.<zone>` records (e.g. "play.example.com"). */
	GS_DNS_ZONE: z.string().optional(),
	GS_GAME_ID: GameIdSchema,
	GS_LOCATION: LocationIdSchema,
	GS_PLAN_ID: PlanIdSchema,
	/** "true" to run the VM, "false" to hibernate (only Volume/IP/Firewall are kept). */
	GS_RUNNING: z.enum(["true", "false"]),
	GS_SERVER_ID: z.string().min(1),
	GS_SLUG: z.string().regex(/^[a-z0-9-]{3,40}$/),
	/** Optional comma separated SSH public keys for operator break-glass access. */
	GS_SSH_KEYS: z.string().optional(),
});
export type GameServerStackEnv = z.infer<typeof GameServerStackEnvSchema>;
