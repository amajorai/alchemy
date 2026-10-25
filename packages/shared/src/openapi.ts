import { z } from "zod";

import {
	AccountDeletionStatusDtoSchema,
	RequestAccountDeletionInputSchema,
} from "./account-deletion";
import {
	AccountAuditQuerySchema,
	AccountAuditResponseSchema,
	AccountSessionsResponseSchema,
	RevokeOtherSessionsResponseSchema,
} from "./account-security";
import {
	AcceptEulaInputSchema,
	AccountDtoSchema,
	AccountExportDtoSchema,
	ActivityEntryDtoSchema,
	ChangePlanInputSchema,
	ChangePlanResponseSchema,
	CheckoutResponseSchema,
	CreateNotificationChannelResponseSchema,
	CreateServerInputSchema,
	CreateServerResponseSchema,
	FileListResponseSchema,
	GameServerDtoSchema,
	HealthLiveDtoSchema,
	HealthReadyDtoSchema,
	JobDetailDtoSchema,
	JobsResponseSchema,
	NotificationChannelDtoSchema,
	NotificationChannelsResponseSchema,
	NotificationTestResponseSchema,
	PlayerListsResponseSchema,
	PowerActionSchema,
	UpdateServerInputSchema,
} from "./api";
import {
	ApiKeyDtoSchema,
	ApiKeysResponseSchema,
	CreateApiKeyInputSchema,
	CreateApiKeyResponseSchema,
	UpdateApiKeyInputSchema,
	WsTicketInputSchema,
	WsTicketResponseSchema,
} from "./api-keys";
import {
	CapacityGaugeDtoSchema,
	JoinWaitlistInputSchema,
	JoinWaitlistResponseSchema,
	PlanAvailabilityResponseSchema,
	WaitlistResponseSchema,
} from "./availability";
import {
	BackupRecordDtoSchema,
	BackupsResponseSchema,
	CreateBackupInputSchema,
} from "./backups-offsite";
import { CrashIncidentsResponseSchema } from "./crashes";
import {
	AddCustomDomainInputSchema,
	CustomDomainDtoSchema,
	DomainsResponseSchema,
	SubdomainAvailabilitySchema,
} from "./domains";
import { FileSearchQuerySchema, FsSearchResultSchema } from "./file-search";
import {
	FleetRedeployInputSchema,
	FleetResponseSchema,
	FleetRolloutDtoSchema,
} from "./fleet";
import { AcceptTermsInputSchema, LegalIndexDtoSchema } from "./legal";
import { MetricsQuerySchema, MetricsResponseSchema } from "./metrics";
import {
	InstallModpackInputSchema,
	InstallModpackResponseSchema,
	ModpackPreflightSchema,
	ModpackSearchQuerySchema,
	ModpackSearchResponseSchema,
	ModpackVersionsResponseSchema,
} from "./modpacks";
import {
	InstalledModsResponseSchema,
	InstallModInputSchema,
	InstallModResponseSchema,
	ModSearchQuerySchema,
	ModSearchResponseSchema,
	ModVersionsResponseSchema,
	RemoveModInputSchema,
} from "./mods";
import {
	NotificationChannelInputSchema,
	UpdateNotificationChannelInputSchema,
} from "./notifications";
import { PlatformStatusDtoSchema } from "./observability";
import {
	AcceptInviteResponseSchema,
	CreateInviteInputSchema,
	CreateInviteResponseSchema,
	InvitePreviewSchema,
	MemberDtoSchema,
	MembersResponseSchema,
	type Permission,
	UpdateMemberInputSchema,
} from "./permissions";
import { TrialStatusDtoSchema } from "./plans";
import {
	PlayerActionInputSchema,
	PlayerActionResponseSchema,
	PlayersSnapshotSchema,
} from "./players";
import { PowerStateSchema, StatsSchema } from "./protocol";
import {
	BadgeQuerySchema,
	PublicServerStatusDtoSchema,
	PublicWakeInputSchema,
	PublicWakeResponseSchema,
} from "./public-status";
import {
	CreateScheduleInputSchema,
	ScheduleDtoSchema,
	SchedulesResponseSchema,
	UpdateScheduleInputSchema,
} from "./schedules";
import {
	SftpCredentialCreatedDtoSchema,
	SftpCredentialDtoSchema,
	SftpServerInfoDtoSchema,
} from "./sftp";
import {
	ChangeVersionInputSchema,
	ChangeVersionResponseSchema,
	MinecraftVersionsQuerySchema,
	MinecraftVersionsResponseSchema,
	ServerVersionDtoSchema,
} from "./versions";
import {
	ActivateWorldInputSchema,
	DownloadWorldResponseSchema,
	ImportWorldInputSchema,
	ResetWorldInputSchema,
	WorldsResponseSchema,
} from "./worlds";

/**
 * Machine-readable route registry (v4 F3). Every public REST route of
 * `apps/server` is listed here with its auth, permission and schemas; the
 * server serves {@link buildOpenApiDocument}(API_ROUTES) at
 * `/api/openapi.json` and a contract test checks that the Hono app and
 * this list agree. The docs site renders a generated reference from the
 * same document (`scripts/generate-api-reference.ts`).
 *
 * Paths use OpenAPI templates (`{id}`); Hono's `:id` form is
 * {@link toHonoPath}.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RouteAuth =
	/** No authentication. */
	| "public"
	/** Session cookie / bearer session token, or an API key. */
	| "user"
	/** A session only (API keys get 403 `session_required`). */
	| "session"
	/** Operator session (ADMIN_EMAILS). */
	| "operator";

/**
 * Required access on `/api/servers/{id}/*` routes: a permission, several
 * (all required), "owner" (owner role), or "member" (any access).
 */
export type RouteAccess =
	| Permission
	| readonly Permission[]
	| "owner"
	| "member";

export type RouteResponseKind =
	| "json"
	| "stream"
	| "redirect"
	| "svg"
	| "websocket"
	| "file"
	| "multipart";

export interface ApiRoute {
	readonly access?: RouteAccess;
	readonly auth: RouteAuth;
	readonly body?: z.ZodType;
	readonly method: HttpMethod;
	readonly path: string;
	readonly query?: z.ZodType;
	/** JSON response body (2xx). */
	readonly response?: z.ZodType;
	readonly responseKind?: RouteResponseKind;
	readonly since: "v1" | "v2" | "v3" | "v4" | "v5" | "v6" | "v7";
	readonly summary: string;
	readonly tag: string;
}

const Ok = z.object({ ok: z.literal(true) });
const Lines = z.object({ lines: z.array(z.string()) });
const ServersResponse = z.object({ servers: z.array(GameServerDtoSchema) });
const PathQuery = z.object({ path: z.string() });
const BackupScopeQuery = z.object({
	scope: z.enum(["local", "remote", "all"]).default("all"),
});

const S = "/api/servers/{id}";

function route(spec: ApiRoute): ApiRoute {
	return spec;
}

const PRE_V5_ROUTES: readonly ApiRoute[] = [
	// ---- catalog / account ------------------------------------------------
	route({
		auth: "public",
		method: "GET",
		path: "/api/catalog",
		since: "v1",
		summary: "Games, plans, locations and platform features",
		tag: "Catalog",
	}),
	route({
		auth: "public",
		method: "GET",
		path: "/api/catalog/minecraft/versions",
		query: MinecraftVersionsQuerySchema,
		response: MinecraftVersionsResponseSchema,
		since: "v4",
		summary: "Minecraft versions per server type",
		tag: "Catalog",
	}),
	route({
		auth: "user",
		method: "GET",
		path: "/api/account",
		response: AccountDtoSchema,
		since: "v4",
		summary: "The caller's account",
		tag: "Account",
	}),
	route({
		auth: "user",
		method: "GET",
		path: "/api/account/trial",
		response: TrialStatusDtoSchema,
		since: "v4",
		summary: "Free trial status",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/account/api-keys",
		response: ApiKeysResponseSchema,
		since: "v4",
		summary: "List API keys",
		tag: "Account",
	}),
	route({
		auth: "session",
		body: CreateApiKeyInputSchema,
		method: "POST",
		path: "/api/account/api-keys",
		response: CreateApiKeyResponseSchema,
		since: "v4",
		summary: "Create an API key (returned once)",
		tag: "Account",
	}),
	route({
		auth: "session",
		body: UpdateApiKeyInputSchema,
		method: "PATCH",
		path: "/api/account/api-keys/{keyId}",
		response: ApiKeyDtoSchema,
		since: "v4",
		summary: "Rename, disable or rescope an API key",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "DELETE",
		path: "/api/account/api-keys/{keyId}",
		response: Ok,
		since: "v4",
		summary: "Revoke an API key",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/account/sftp",
		response: SftpCredentialDtoSchema,
		since: "v4",
		summary: "SFTP credential",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "POST",
		path: "/api/account/sftp",
		response: SftpCredentialCreatedDtoSchema,
		since: "v4",
		summary: "Create or rotate the SFTP password (returned once)",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "DELETE",
		path: "/api/account/sftp",
		response: Ok,
		since: "v4",
		summary: "Revoke the SFTP credential",
		tag: "Account",
	}),
	route({
		auth: "user",
		body: WsTicketInputSchema,
		method: "POST",
		path: "/api/ws-ticket",
		response: WsTicketResponseSchema,
		since: "v4",
		summary: "Short-lived WebSocket ticket",
		tag: "Account",
	}),
	route({
		auth: "user",
		method: "GET",
		path: "/api/subdomains/{label}/available",
		response: SubdomainAvailabilitySchema,
		since: "v4",
		summary: "Check a vanity subdomain",
		tag: "Domains",
	}),

	// ---- servers ------------------------------------------------------------
	route({
		auth: "user",
		method: "GET",
		path: "/api/servers",
		response: ServersResponse,
		since: "v1",
		summary: "Owned and shared servers",
		tag: "Servers",
	}),
	route({
		auth: "user",
		body: CreateServerInputSchema,
		method: "POST",
		path: "/api/servers",
		response: CreateServerResponseSchema,
		since: "v1",
		summary: "Create a server",
		tag: "Servers",
	}),
	route({
		access: "member",
		auth: "user",
		method: "GET",
		path: S,
		response: GameServerDtoSchema,
		since: "v1",
		summary: "Get a server",
		tag: "Servers",
	}),
	route({
		access: "settings",
		auth: "user",
		body: UpdateServerInputSchema,
		method: "PATCH",
		path: S,
		response: GameServerDtoSchema,
		since: "v1",
		summary: "Update settings, subdomain, ports, SFTP, public status",
		tag: "Servers",
	}),
	route({
		access: "delete",
		auth: "user",
		method: "DELETE",
		path: S,
		response: GameServerDtoSchema,
		since: "v1",
		summary: "Delete a server",
		tag: "Servers",
	}),
	route({
		access: "power",
		auth: "user",
		body: z.object({ action: PowerActionSchema }),
		method: "POST",
		path: `${S}/power`,
		response: Ok,
		since: "v1",
		summary: "Start, stop, restart or kill",
		tag: "Power",
	}),
	route({
		access: "power",
		auth: "user",
		method: "POST",
		path: `${S}/hibernate`,
		response: GameServerDtoSchema,
		since: "v1",
		summary: "Hibernate (scale to zero)",
		tag: "Power",
	}),
	route({
		access: "power",
		auth: "user",
		method: "POST",
		path: `${S}/wake`,
		response: GameServerDtoSchema,
		since: "v1",
		summary: "Wake from hibernation",
		tag: "Power",
	}),
	route({
		access: "power",
		auth: "user",
		body: z.object({ wipeData: z.boolean().default(false) }),
		method: "POST",
		path: `${S}/reinstall`,
		response: Ok,
		since: "v1",
		summary: "Reinstall the game",
		tag: "Power",
	}),
	route({
		access: "power",
		auth: "user",
		method: "POST",
		path: `${S}/redeploy`,
		response: GameServerDtoSchema,
		since: "v1",
		summary: "Redeploy the VM",
		tag: "Power",
	}),
	route({
		access: "console.write",
		auth: "user",
		body: z.object({ command: z.string().min(1).max(4096) }),
		method: "POST",
		path: `${S}/command`,
		response: Ok,
		since: "v1",
		summary: "Run a console command",
		tag: "Console",
	}),
	route({
		access: "console.read",
		auth: "user",
		method: "GET",
		path: `${S}/console`,
		query: z.object({
			lines: z.coerce.number().int().min(1).max(5000).default(500),
		}),
		response: Lines,
		since: "v1",
		summary: "Console scrollback",
		tag: "Console",
	}),
	route({
		access: "console.read",
		auth: "user",
		method: "GET",
		path: `${S}/stats`,
		response: z.object({
			state: PowerStateSchema.nullable(),
			stats: StatsSchema.nullable(),
		}),
		since: "v1",
		summary: "Live stats",
		tag: "Console",
	}),
	route({
		access: "console.read",
		auth: "user",
		method: "GET",
		path: `${S}/metrics`,
		query: MetricsQuerySchema,
		response: MetricsResponseSchema,
		since: "v4",
		summary: "Metrics history and insights",
		tag: "Console",
	}),
	route({
		access: "member",
		auth: "user",
		method: "GET",
		path: `${S}/jobs`,
		response: JobsResponseSchema,
		since: "v1",
		summary: "Provisioning jobs (summaries)",
		tag: "Servers",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "GET",
		path: `${S}/jobs/{jobId}`,
		response: JobDetailDtoSchema,
		since: "v3",
		summary: "Provisioning job with its log",
		tag: "Servers",
	}),
	route({
		access: "member",
		auth: "user",
		method: "GET",
		path: `${S}/activity`,
		query: z.object({
			limit: z.coerce.number().int().min(1).max(200).optional(),
		}),
		response: z.object({ activity: z.array(ActivityEntryDtoSchema) }),
		since: "v1",
		summary: "Activity log",
		tag: "Servers",
	}),
	route({
		access: "member",
		auth: "user",
		method: "GET",
		path: `${S}/ws`,
		responseKind: "websocket",
		since: "v1",
		summary:
			"Live console, stats and events (WebSocket; `?ticket=` for non-browser clients)",
		tag: "Console",
	}),
	route({
		access: "member",
		auth: "user",
		method: "POST",
		path: `${S}/ai`,
		responseKind: "stream",
		since: "v1",
		summary: "Server admin assistant (AI SDK UI message stream)",
		tag: "Console",
	}),
	route({
		access: "billing",
		auth: "user",
		method: "POST",
		path: `${S}/checkout`,
		response: CheckoutResponseSchema,
		since: "v2",
		summary: "Reopen the checkout of an unpaid server",
		tag: "Billing",
	}),
	route({
		access: "billing",
		auth: "user",
		body: ChangePlanInputSchema,
		method: "POST",
		path: `${S}/plan`,
		response: ChangePlanResponseSchema,
		since: "v2",
		summary: "Change plan (ends a trial)",
		tag: "Billing",
	}),

	// ---- files ----------------------------------------------------------------
	route({
		access: "files.read",
		auth: "user",
		method: "GET",
		path: `${S}/files`,
		query: PathQuery,
		response: FileListResponseSchema,
		since: "v1",
		summary: "List a directory",
		tag: "Files",
	}),
	route({
		access: "files.read",
		auth: "user",
		method: "GET",
		path: `${S}/files/content`,
		query: PathQuery,
		response: z.object({ content: z.string(), size: z.number() }),
		since: "v1",
		summary: "Read a text file",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ content: z.string(), path: z.string() }),
		method: "PUT",
		path: `${S}/files/content`,
		response: Ok,
		since: "v1",
		summary: "Write a text file",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: PathQuery,
		method: "POST",
		path: `${S}/files/mkdir`,
		response: Ok,
		since: "v1",
		summary: "Create a directory",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ from: z.string(), to: z.string() }),
		method: "POST",
		path: `${S}/files/rename`,
		response: Ok,
		since: "v1",
		summary: "Rename or move",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ from: z.string(), to: z.string() }),
		method: "POST",
		path: `${S}/files/copy`,
		response: Ok,
		since: "v1",
		summary: "Copy",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ paths: z.array(z.string()).min(1) }),
		method: "POST",
		path: `${S}/files/delete`,
		response: Ok,
		since: "v1",
		summary: "Delete",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ mode: z.string(), path: z.string() }),
		method: "POST",
		path: `${S}/files/chmod`,
		response: Ok,
		since: "v1",
		summary: "Change mode",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({
			destination: z.string(),
			paths: z.array(z.string()).min(1),
		}),
		method: "POST",
		path: `${S}/files/compress`,
		response: Ok,
		since: "v1",
		summary: "Compress into an archive",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ destination: z.string(), path: z.string() }),
		method: "POST",
		path: `${S}/files/extract`,
		response: Ok,
		since: "v1",
		summary: "Extract an archive",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		body: z.object({ path: z.string(), url: z.string().url() }),
		method: "POST",
		path: `${S}/files/pull`,
		response: Ok,
		since: "v1",
		summary: "Download a URL onto the server",
		tag: "Files",
	}),
	route({
		access: "files.write",
		auth: "user",
		method: "POST",
		path: `${S}/files/upload`,
		query: PathQuery,
		response: z.object({ ok: z.literal(true), uploaded: z.array(z.string()) }),
		responseKind: "multipart",
		since: "v1",
		summary: "Upload files (multipart field `files`)",
		tag: "Files",
	}),
	route({
		access: "files.read",
		auth: "user",
		method: "GET",
		path: `${S}/files/download`,
		query: PathQuery,
		responseKind: "file",
		since: "v1",
		summary: "Download a file",
		tag: "Files",
	}),
	route({
		access: "files.read",
		auth: "user",
		method: "GET",
		path: `${S}/sftp`,
		response: SftpServerInfoDtoSchema,
		since: "v4",
		summary: "SFTP connection details",
		tag: "Files",
	}),

	// ---- backups -------------------------------------------------------------
	route({
		access: "backups",
		auth: "user",
		method: "GET",
		path: `${S}/backups`,
		response: BackupsResponseSchema,
		since: "v1",
		summary: "Local and offsite backups",
		tag: "Backups",
	}),
	route({
		access: "backups",
		auth: "user",
		body: CreateBackupInputSchema,
		method: "POST",
		path: `${S}/backups`,
		response: BackupRecordDtoSchema,
		since: "v1",
		summary: "Create a backup",
		tag: "Backups",
	}),
	route({
		access: "backups",
		auth: "user",
		method: "POST",
		path: `${S}/backups/{backupId}/offsite`,
		response: BackupRecordDtoSchema,
		since: "v4",
		summary: "Copy a local backup offsite",
		tag: "Backups",
	}),
	route({
		access: "backups",
		auth: "user",
		method: "GET",
		path: `${S}/backups/{backupId}/download`,
		responseKind: "redirect",
		since: "v4",
		summary: "Download an offsite backup (302)",
		tag: "Backups",
	}),
	route({
		access: "backups",
		auth: "user",
		method: "POST",
		path: `${S}/backups/{backupId}/restore`,
		response: Ok,
		since: "v1",
		summary: "Restore a backup",
		tag: "Backups",
	}),
	route({
		access: "backups",
		auth: "user",
		method: "DELETE",
		path: `${S}/backups/{backupId}`,
		query: BackupScopeQuery,
		response: Ok,
		since: "v1",
		summary: "Delete a backup",
		tag: "Backups",
	}),

	// ---- worlds / version / modpacks / mods ---------------------------------
	route({
		access: "files.read",
		auth: "user",
		method: "GET",
		path: `${S}/worlds`,
		response: WorldsResponseSchema,
		since: "v4",
		summary: "List worlds",
		tag: "Worlds",
	}),
	route({
		access: ["files.write", "power"],
		auth: "user",
		body: ActivateWorldInputSchema,
		method: "POST",
		path: `${S}/worlds/activate`,
		response: WorldsResponseSchema,
		since: "v4",
		summary: "Switch the active world",
		tag: "Worlds",
	}),
	route({
		access: ["files.write", "power"],
		auth: "user",
		body: ResetWorldInputSchema,
		method: "POST",
		path: `${S}/worlds/reset`,
		response: WorldsResponseSchema,
		since: "v4",
		summary: "Regenerate a world",
		tag: "Worlds",
	}),
	route({
		access: ["files.write", "power"],
		auth: "user",
		body: ImportWorldInputSchema,
		method: "POST",
		path: `${S}/worlds/import`,
		response: WorldsResponseSchema,
		since: "v4",
		summary: "Import an uploaded world",
		tag: "Worlds",
	}),
	route({
		access: ["files.read", "files.write"],
		auth: "user",
		body: z.object({ name: z.string() }),
		method: "POST",
		path: `${S}/worlds/download`,
		response: DownloadWorldResponseSchema,
		since: "v4",
		summary: "Export a world to a zip",
		tag: "Worlds",
	}),
	route({
		access: "files.write",
		auth: "user",
		method: "DELETE",
		path: `${S}/worlds/{name}`,
		response: WorldsResponseSchema,
		since: "v4",
		summary: "Delete a world",
		tag: "Worlds",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "GET",
		path: `${S}/version`,
		response: ServerVersionDtoSchema,
		since: "v4",
		summary: "Configured and last-run version",
		tag: "Versions",
	}),
	route({
		access: ["settings", "power"],
		auth: "user",
		body: ChangeVersionInputSchema,
		method: "POST",
		path: `${S}/version`,
		response: ChangeVersionResponseSchema,
		since: "v4",
		summary: "Change software or version",
		tag: "Versions",
	}),
	route({
		access: "mods",
		auth: "user",
		method: "GET",
		path: `${S}/modpacks/search`,
		query: ModpackSearchQuerySchema,
		response: ModpackSearchResponseSchema,
		since: "v4",
		summary: "Search modpacks",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		method: "GET",
		path: `${S}/modpacks/{source}/{packId}/versions`,
		response: ModpackVersionsResponseSchema,
		since: "v4",
		summary: "Modpack versions",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		body: InstallModpackInputSchema,
		method: "POST",
		path: `${S}/modpacks/preflight`,
		response: ModpackPreflightSchema,
		since: "v4",
		summary: "Check memory and disk for a modpack",
		tag: "Mods",
	}),
	route({
		access: ["mods", "power"],
		auth: "user",
		body: InstallModpackInputSchema,
		method: "POST",
		path: `${S}/modpacks/install`,
		response: InstallModpackResponseSchema,
		since: "v4",
		summary: "Install a modpack",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		method: "GET",
		path: `${S}/mods`,
		response: InstalledModsResponseSchema,
		since: "v2",
		summary: "Installed mods and plugins",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		method: "GET",
		path: `${S}/mods/search`,
		query: ModSearchQuerySchema,
		response: ModSearchResponseSchema,
		since: "v2",
		summary: "Search mods and plugins",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		method: "GET",
		path: `${S}/mods/projects/{projectId}/versions`,
		query: z.object({
			source: z.enum(["modrinth", "hangar", "spiget"]).default("modrinth"),
		}),
		response: ModVersionsResponseSchema,
		since: "v2",
		summary: "Mod versions",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		body: InstallModInputSchema,
		method: "POST",
		path: `${S}/mods/install`,
		response: InstallModResponseSchema,
		since: "v2",
		summary: "Install a mod or plugin",
		tag: "Mods",
	}),
	route({
		access: "mods",
		auth: "user",
		body: RemoveModInputSchema,
		method: "POST",
		path: `${S}/mods/remove`,
		response: Ok,
		since: "v2",
		summary: "Remove a mod or plugin",
		tag: "Mods",
	}),

	// ---- players / schedules / members / notifications / domains ----------
	route({
		access: "players",
		auth: "user",
		method: "GET",
		path: `${S}/players`,
		response: PlayersSnapshotSchema,
		since: "v2",
		summary: "Online players",
		tag: "Players",
	}),
	route({
		access: "players",
		auth: "user",
		body: PlayerActionInputSchema,
		method: "POST",
		path: `${S}/players/action`,
		response: PlayerActionResponseSchema,
		since: "v2",
		summary: "Kick, ban, op, whitelist",
		tag: "Players",
	}),
	route({
		access: "players",
		auth: "user",
		method: "GET",
		path: `${S}/players/lists`,
		response: PlayerListsResponseSchema,
		since: "v2",
		summary: "Ops, whitelist and ban lists",
		tag: "Players",
	}),
	route({
		access: "schedules",
		auth: "user",
		method: "GET",
		path: `${S}/schedules`,
		response: SchedulesResponseSchema,
		since: "v2",
		summary: "List schedules",
		tag: "Schedules",
	}),
	route({
		access: "schedules",
		auth: "user",
		body: CreateScheduleInputSchema,
		method: "POST",
		path: `${S}/schedules`,
		response: ScheduleDtoSchema,
		since: "v2",
		summary: "Create a schedule",
		tag: "Schedules",
	}),
	route({
		access: "schedules",
		auth: "user",
		body: UpdateScheduleInputSchema,
		method: "PATCH",
		path: `${S}/schedules/{scheduleId}`,
		response: ScheduleDtoSchema,
		since: "v2",
		summary: "Update a schedule",
		tag: "Schedules",
	}),
	route({
		access: "schedules",
		auth: "user",
		method: "DELETE",
		path: `${S}/schedules/{scheduleId}`,
		response: Ok,
		since: "v2",
		summary: "Delete a schedule",
		tag: "Schedules",
	}),
	route({
		access: "schedules",
		auth: "user",
		method: "POST",
		path: `${S}/schedules/{scheduleId}/run`,
		response: ScheduleDtoSchema,
		since: "v2",
		summary: "Run a schedule now",
		tag: "Schedules",
	}),
	route({
		access: "owner",
		auth: "user",
		method: "GET",
		path: `${S}/members`,
		response: MembersResponseSchema,
		since: "v2",
		summary: "Members and invites",
		tag: "Members",
	}),
	route({
		access: "owner",
		auth: "user",
		body: CreateInviteInputSchema,
		method: "POST",
		path: `${S}/members/invites`,
		response: CreateInviteResponseSchema,
		since: "v2",
		summary: "Invite a member",
		tag: "Members",
	}),
	route({
		access: "owner",
		auth: "user",
		method: "DELETE",
		path: `${S}/members/invites/{inviteId}`,
		response: Ok,
		since: "v2",
		summary: "Revoke an invite",
		tag: "Members",
	}),
	route({
		access: "owner",
		auth: "user",
		body: UpdateMemberInputSchema,
		method: "PATCH",
		path: `${S}/members/{memberId}`,
		response: MemberDtoSchema,
		since: "v2",
		summary: "Change a member's permissions",
		tag: "Members",
	}),
	route({
		access: "member",
		auth: "user",
		method: "DELETE",
		path: `${S}/members/{memberId}`,
		response: Ok,
		since: "v2",
		summary: "Remove a member (or leave with `me`)",
		tag: "Members",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/invites/{token}",
		response: InvitePreviewSchema,
		since: "v2",
		summary: "Preview an invite",
		tag: "Members",
	}),
	route({
		auth: "session",
		method: "POST",
		path: "/api/invites/{token}/accept",
		response: AcceptInviteResponseSchema,
		since: "v2",
		summary: "Accept an invite",
		tag: "Members",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "GET",
		path: `${S}/notifications`,
		response: NotificationChannelsResponseSchema,
		since: "v3",
		summary: "Notification channels",
		tag: "Notifications",
	}),
	route({
		access: "settings",
		auth: "user",
		body: NotificationChannelInputSchema,
		method: "POST",
		path: `${S}/notifications`,
		response: CreateNotificationChannelResponseSchema,
		since: "v3",
		summary: "Add a channel",
		tag: "Notifications",
	}),
	route({
		access: "settings",
		auth: "user",
		body: UpdateNotificationChannelInputSchema,
		method: "PATCH",
		path: `${S}/notifications/{nid}`,
		response: NotificationChannelDtoSchema,
		since: "v3",
		summary: "Update a channel",
		tag: "Notifications",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "DELETE",
		path: `${S}/notifications/{nid}`,
		response: Ok,
		since: "v3",
		summary: "Delete a channel",
		tag: "Notifications",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "POST",
		path: `${S}/notifications/{nid}/test`,
		response: NotificationTestResponseSchema,
		since: "v3",
		summary: "Send a test notification",
		tag: "Notifications",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "GET",
		path: `${S}/domains`,
		response: DomainsResponseSchema,
		since: "v4",
		summary: "Subdomain and custom domains",
		tag: "Domains",
	}),
	route({
		access: "settings",
		auth: "user",
		body: AddCustomDomainInputSchema,
		method: "POST",
		path: `${S}/domains`,
		response: CustomDomainDtoSchema,
		since: "v4",
		summary: "Add a custom domain",
		tag: "Domains",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "POST",
		path: `${S}/domains/{host}/verify`,
		response: CustomDomainDtoSchema,
		since: "v4",
		summary: "Verify a custom domain now",
		tag: "Domains",
	}),
	route({
		access: "settings",
		auth: "user",
		method: "DELETE",
		path: `${S}/domains/{host}`,
		response: Ok,
		since: "v4",
		summary: "Remove a custom domain",
		tag: "Domains",
	}),

	// ---- public / operator / health -----------------------------------------
	route({
		auth: "public",
		method: "GET",
		path: "/api/public/servers/{label}",
		response: PublicServerStatusDtoSchema,
		since: "v4",
		summary: "Public server status",
		tag: "Public",
	}),
	route({
		auth: "public",
		method: "GET",
		path: "/api/public/servers/{label}/badge.svg",
		query: BadgeQuerySchema,
		responseKind: "svg",
		since: "v4",
		summary: "Status badge",
		tag: "Public",
	}),
	route({
		auth: "public",
		body: PublicWakeInputSchema,
		method: "POST",
		path: "/api/public/servers/{label}/wake",
		response: PublicWakeResponseSchema,
		since: "v4",
		summary: "Wake a sleeping public server",
		tag: "Public",
	}),
	route({
		auth: "operator",
		method: "GET",
		path: "/api/admin/fleet",
		response: FleetResponseSchema,
		since: "v4",
		summary: "Fleet agents and rollouts",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		body: FleetRedeployInputSchema,
		method: "POST",
		path: "/api/admin/fleet/redeploy",
		response: FleetRolloutDtoSchema,
		since: "v4",
		summary: "Start a staged redeploy",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		method: "POST",
		path: "/api/admin/fleet/rollouts/{rolloutId}/halt",
		response: FleetRolloutDtoSchema,
		since: "v4",
		summary: "Halt a rollout",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		method: "POST",
		path: "/api/admin/fleet/rollouts/{rolloutId}/resume",
		response: FleetRolloutDtoSchema,
		since: "v4",
		summary: "Resume a halted rollout",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		method: "POST",
		path: "/api/admin/fleet/rollouts/{rolloutId}/cancel",
		response: FleetRolloutDtoSchema,
		since: "v4",
		summary: "Cancel a rollout",
		tag: "Operator",
	}),
	route({
		auth: "public",
		method: "GET",
		path: "/health/live",
		response: HealthLiveDtoSchema,
		since: "v3",
		summary: "Liveness",
		tag: "Health",
	}),
	route({
		auth: "public",
		method: "GET",
		path: "/health/ready",
		response: HealthReadyDtoSchema,
		since: "v3",
		summary: "Readiness (503 when not ready)",
		tag: "Health",
	}),
];

/**
 * v5 routes (B3, B5, B6, B7, H7), mounted by the server and part of
 * {@link API_ROUTES}.
 */
export const V5_ROUTES: readonly ApiRoute[] = [
	route({
		auth: "public",
		method: "GET",
		path: "/api/plans/availability",
		response: PlanAvailabilityResponseSchema,
		since: "v5",
		summary: "Live stock per plan and location",
		tag: "Catalog",
	}),
	route({
		auth: "public",
		body: JoinWaitlistInputSchema,
		method: "POST",
		path: "/api/waitlist",
		response: JoinWaitlistResponseSchema,
		since: "v5",
		summary: "Join the waitlist for a sold-out plan or coming-soon region",
		tag: "Catalog",
	}),
	route({
		auth: "public",
		method: "GET",
		path: "/api/legal",
		response: LegalIndexDtoSchema,
		since: "v5",
		summary: "Legal documents and their current version",
		tag: "Catalog",
	}),
	route({
		auth: "session",
		body: AcceptTermsInputSchema,
		method: "POST",
		path: "/api/account/consent",
		response: AccountDtoSchema,
		since: "v5",
		summary: "Accept the current Terms, Privacy and Acceptable Use policies",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/account/export",
		response: AccountExportDtoSchema,
		since: "v5",
		summary: "Export all account data as JSON",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/account/deletion",
		response: AccountDeletionStatusDtoSchema,
		since: "v5",
		summary: "Account deletion status",
		tag: "Account",
	}),
	route({
		auth: "session",
		body: RequestAccountDeletionInputSchema,
		method: "POST",
		path: "/api/account/deletion",
		response: AccountDeletionStatusDtoSchema,
		since: "v5",
		summary:
			"Delete the account (servers torn down now, data purged after the grace period)",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "DELETE",
		path: "/api/account/deletion",
		response: AccountDeletionStatusDtoSchema,
		since: "v5",
		summary: "Cancel a pending account deletion",
		tag: "Account",
	}),
	route({
		access: "power",
		auth: "user",
		body: AcceptEulaInputSchema,
		method: "POST",
		path: `${S}/eula`,
		response: GameServerDtoSchema,
		since: "v5",
		summary: "Accept the game's EULA",
		tag: "Servers",
	}),
	route({
		auth: "operator",
		method: "GET",
		path: "/api/admin/waitlist",
		response: WaitlistResponseSchema,
		since: "v5",
		summary: "Waitlist entries and counts",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		method: "GET",
		path: "/api/admin/capacity",
		response: CapacityGaugeDtoSchema,
		since: "v5",
		summary: "Hetzner account capacity gauge",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		body: z.object({ reason: z.string().trim().max(500).optional() }),
		method: "POST",
		path: "/api/admin/servers/{serverId}/quarantine",
		response: GameServerDtoSchema,
		since: "v5",
		summary:
			"Quarantine a server's wake address (M4: auto-wake off, Floating IP off the waker)",
		tag: "Operator",
	}),
	route({
		auth: "operator",
		method: "DELETE",
		path: "/api/admin/servers/{serverId}/quarantine",
		response: GameServerDtoSchema,
		since: "v5",
		summary: "Lift a wake address quarantine",
		tag: "Operator",
	}),
];

/**
 * v6 routes (L8 sessions and audit, L12 status). Not in {@link API_ROUTES}
 * yet: the server lane mounts them and appends them in the same change
 * (the server contract test requires every listed route to be mounted).
 */
export const V6_ROUTES: readonly ApiRoute[] = [
	route({
		auth: "public",
		method: "GET",
		path: "/api/status",
		response: PlatformStatusDtoSchema,
		since: "v6",
		summary: "Platform status and uptime history",
		tag: "Health",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/account/sessions",
		response: AccountSessionsResponseSchema,
		since: "v6",
		summary: "The caller's signed-in sessions",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "DELETE",
		path: "/api/account/sessions/{sessionId}",
		response: Ok,
		since: "v6",
		summary: "Sign out one session",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "POST",
		path: "/api/account/sessions/revoke-others",
		response: RevokeOtherSessionsResponseSchema,
		since: "v6",
		summary: "Sign out every other session",
		tag: "Account",
	}),
	route({
		auth: "session",
		method: "GET",
		path: "/api/account/audit",
		query: AccountAuditQuerySchema,
		response: AccountAuditResponseSchema,
		since: "v6",
		summary: "Account-wide audit log (JSON, or CSV with format=csv)",
		tag: "Account",
	}),
];

/**
 * v7 routes (P1 crash incidents, P7 file search). Not in {@link API_ROUTES}
 * yet: the server lane appends `...V7_ROUTES` when it mounts them (the
 * route-mount parity test in apps/server then covers them).
 */
export const V7_ROUTES: readonly ApiRoute[] = [
	route({
		access: "console.read",
		auth: "user",
		method: "GET",
		path: `${S}/crashes`,
		response: CrashIncidentsResponseSchema,
		since: "v7",
		summary: "Recent crash incidents with matched causes",
		tag: "Console",
	}),
	route({
		access: "files.read",
		auth: "user",
		method: "GET",
		path: `${S}/files/search`,
		query: FileSearchQuerySchema,
		response: FsSearchResultSchema,
		since: "v7",
		summary: "Search files by name and content",
		tag: "Files",
	}),
];

/** Every route of the API (the v1–v4 routes, then {@link V5_ROUTES} and {@link V6_ROUTES}). */
export const API_ROUTES: readonly ApiRoute[] = [
	...PRE_V5_ROUTES,
	...V5_ROUTES,
	...V6_ROUTES,
];

const TEMPLATE_PARAM = /\{(\w+)\}/g;
const NON_WORD_RUN = /[^A-Za-z0-9]+(\w)?/g;

/** `/api/servers/{id}` -> `/api/servers/:id`. */
export function toHonoPath(path: string): string {
	return path.replace(TEMPLATE_PARAM, ":$1");
}

/** Path parameter names of a templated path. */
export function pathParams(path: string): string[] {
	return [...path.matchAll(TEMPLATE_PARAM)].map((match) => match[1] ?? "");
}

type JsonSchema = Record<string, unknown>;

function jsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
	const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
		io,
		unrepresentable: "any",
	}) as JsonSchema;
	return rest;
}

function queryParameters(schema: z.ZodType): JsonSchema[] {
	const converted = jsonSchema(schema, "input");
	const properties = (converted.properties ?? {}) as Record<string, JsonSchema>;
	const required = new Set((converted.required as string[] | undefined) ?? []);
	return Object.entries(properties).map(([name, property]) => ({
		in: "query",
		name,
		required: required.has(name),
		schema: property,
	}));
}

function accessDescription(access: RouteAccess | undefined): string | null {
	if (access === undefined) {
		return null;
	}
	if (access === "owner") {
		return "Requires the server owner.";
	}
	if (access === "member") {
		return "Requires any access to the server.";
	}
	const list = typeof access === "string" ? [access] : [...access];
	return `Requires permission: ${list.join(", ")}.`;
}

const SECURITY: Record<RouteAuth, JsonSchema[]> = {
	operator: [{ session: [] }],
	public: [],
	session: [{ session: [] }],
	user: [{ session: [] }, { apiKey: [] }],
};

/** Build the OpenAPI 3.1 document served at `/api/openapi.json`. */
export function buildOpenApiDocument(
	routes: readonly ApiRoute[],
	info: { serverUrl: string; version: string }
): JsonSchema {
	const paths: Record<string, Record<string, JsonSchema>> = {};
	for (const spec of routes) {
		const parameters: JsonSchema[] = pathParams(spec.path).map((name) => ({
			in: "path",
			name,
			required: true,
			schema: { type: "string" },
		}));
		if (spec.query) {
			parameters.push(...queryParameters(spec.query));
		}
		const responses: Record<string, JsonSchema> = {};
		if (spec.responseKind === "redirect") {
			responses["302"] = { description: "Redirect to a presigned URL" };
		} else if (spec.responseKind === "websocket") {
			responses["101"] = { description: "WebSocket upgrade" };
		} else {
			responses["200"] = spec.response
				? {
						content: {
							"application/json": {
								schema: jsonSchema(spec.response, "output"),
							},
						},
						description: "OK",
					}
				: { description: "OK" };
		}
		responses.default = {
			content: {
				"application/json": {
					schema: {
						properties: {
							error: {
								properties: {
									code: { type: "string" },
									details: {},
									message: { type: "string" },
								},
								required: ["code", "message"],
								type: "object",
							},
						},
						required: ["error"],
						type: "object",
					},
				},
			},
			description: "Error (`ApiError`)",
		};
		const operation: JsonSchema = {
			operationId: `${spec.method.toLowerCase()}${spec.path.replace(NON_WORD_RUN, (_, c: string | undefined) => (c ?? "").toUpperCase())}`,
			parameters,
			responses,
			security: SECURITY[spec.auth],
			summary: spec.summary,
			tags: [spec.tag],
			"x-alchemy-since": spec.since,
		};
		const description = accessDescription(spec.access);
		if (description) {
			operation.description = description;
		}
		if (spec.body) {
			operation.requestBody = {
				content: {
					"application/json": { schema: jsonSchema(spec.body, "input") },
				},
				required: true,
			};
		}
		paths[spec.path] ??= {};
		(paths[spec.path] as Record<string, JsonSchema>)[
			spec.method.toLowerCase()
		] = operation;
	}
	return {
		components: {
			securitySchemes: {
				apiKey: {
					bearerFormat: "agc_…",
					description: "Personal API key (Account > API keys)",
					scheme: "bearer",
					type: "http",
				},
				session: {
					description: "Better Auth session cookie",
					in: "cookie",
					name: "better-auth.session_token",
					type: "apiKey",
				},
			},
		},
		info: { title: "Alchemy Game Cloud API", version: info.version },
		openapi: "3.1.0",
		paths,
		servers: [{ url: info.serverUrl }],
	};
}
