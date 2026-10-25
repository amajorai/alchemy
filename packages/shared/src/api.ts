import { z } from "zod";

import { AccountDeletionStatusDtoSchema } from "./account-deletion";
import { AccountSecurityDtoSchema } from "./account-security";
import { ActorTypeSchema, ApiKeyDtoSchema } from "./api-keys";
import { BackupRecordDtoSchema } from "./backups-offsite";
import { CrashSummaryDtoSchema } from "./crashes";
import { SubdomainSchema } from "./domains";
import { GameIdSchema } from "./games";
import { ConsentStatusDtoSchema } from "./legal";
import {
	NotificationEventSchema,
	NotificationKindSchema,
} from "./notifications";
import {
	GrantablePermissionSchema,
	MemberRoleSchema,
	ServerAccessSchema,
} from "./permissions";
import {
	LocationIdSchema,
	legacyPlanId,
	PlanIdSchema,
	TrialStatusDtoSchema,
} from "./plans";
import { PlayersSnapshotSchema } from "./players";
import {
	EXTRA_PORTS_ENV_PATTERN,
	ExtraPortInputSchema,
	ExtraPortSchema,
} from "./ports";
import {
	BackupSchema,
	DiskLevelSchema,
	FileEntrySchema,
	PowerStateSchema,
	StatsSchema,
} from "./protocol";
import { PublicStatusSettingsSchema } from "./public-status";
import { ScheduleDtoSchema } from "./schedules";
import { TurnstileTokenSchema } from "./turnstile";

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
 *   GET    /api/servers/:id/activity?limit=      -> { activity: ActivityEntryDto[] }
 *   POST   /api/servers/:id/redeploy             -> GameServerDto
 *
 * ---- v2 ------------------------------------------------------------------
 * Every `/api/servers/:id/*` route requires the permission in [brackets]
 * (see `@alchemy/shared/permissions`; owners hold all). Members without
 * any access get 404, members lacking the permission get 403 `forbidden`.
 * Routes above: GET server/console/stats/jobs/activity [console.read for
 * console/stats; none for GET /:id, jobs, activity], PATCH [settings],
 * DELETE [delete], power/hibernate/wake/reinstall [power], command
 * [console.write], files GET/download [files.read], other files
 * [files.write], backups [backups], ai [any; tools filtered], ws [any;
 * frames filtered], redeploy [power].
 *
 *   PATCH  /api/servers/:id      UpdateServerInput (+ autoWake) -> GameServerDto       [settings]
 *   POST   /api/servers/:id/checkout             -> CheckoutResponse                     [billing]  (F7c: only pending_payment; reuses an open Polar checkout or creates a new one)
 *   POST   /api/servers/:id/plan  ChangePlanInput -> ChangePlanResponse                  [billing]  (F6)
 *
 *   GET    /api/servers/:id/members              -> MembersResponse                      [owner]    (F5)
 *   POST   /api/servers/:id/members/invites CreateInviteInput -> CreateInviteResponse   [owner]
 *   DELETE /api/servers/:id/members/invites/:inviteId -> { ok }                        [owner]    (revoke)
 *   PATCH  /api/servers/:id/members/:memberId UpdateMemberInput -> MemberDto           [owner]
 *   DELETE /api/servers/:id/members/:memberId    -> { ok }                              [owner, or the member itself = leave]
 *   DELETE /api/servers/:id/members/me          -> { ok }                              [member: leave; `me` = SELF_MEMBER_ID]
 *   GET    /api/invites/:token                   -> InvitePreview                        (signed in; any email)
 *   POST   /api/invites/:token/accept            -> AcceptInviteResponse                 (signed in; session email must equal invite email)
 *
 *   GET    /api/servers/:id/schedules            -> SchedulesResponse                    [schedules] (F2)
 *   POST   /api/servers/:id/schedules CreateScheduleInput -> ScheduleDto               [schedules]
 *   PATCH  /api/servers/:id/schedules/:scheduleId UpdateScheduleInput -> ScheduleDto   [schedules]
 *   DELETE /api/servers/:id/schedules/:scheduleId -> { ok }                             [schedules]
 *   POST   /api/servers/:id/schedules/:scheduleId/run -> ScheduleDto (lastRun.status "running") [schedules]
 *
 *   GET    /api/servers/:id/players              -> PlayersSnapshot                      [players]  (F3)
 *   POST   /api/servers/:id/players/action PlayerActionInput -> PlayerActionResponse   [players]
 *   GET    /api/servers/:id/players/lists        -> PlayerListsResponse                  [players]  (ops/whitelist/banned files, parsed)
 *
 *   GET    /api/servers/:id/mods                 -> InstalledModsResponse                [mods]     (F4)
 *   GET    /api/servers/:id/mods/search?query=&offset=&limit=&sort= -> ModSearchResponse [mods]
 *   GET    /api/servers/:id/mods/projects/:projectId/versions -> ModVersionsResponse   [mods]
 *   POST   /api/servers/:id/mods/install InstallModInput -> InstallModResponse          [mods]
 *   POST   /api/servers/:id/mods/remove RemoveModInput -> { ok }                         [mods]
 *
 * Internal (no session; `Authorization: Bearer <WAKER_TOKEN>`, see `@alchemy/shared/waker`):
 *   GET    /internal/waker/v1/assignments        -> WakerAssignmentsResponse
 *   POST   /internal/waker/v1/wake  WakeRequest  -> WakeResponse
 *
 * ---- v3 ------------------------------------------------------------------
 *   GET    /api/servers/:id/jobs                 -> JobsResponse (JobSummaryDto[], no log)  [none]   (H7/H8)
 *   GET    /api/servers/:id/jobs/:jobId          -> JobDetailDto (full, redacted log)       [settings] (H7)
 *   GET    /api/servers/:id/notifications …      -> see `@alchemy/shared/notifications`     [settings] (F1)
 *   GET    /health/live                          -> { ok: true }                            (H12; no auth)
 *   GET    /health/ready                         -> HealthReadyDto (200, or 503 when not ready) (H12; no auth)
 * v3 error codes: `disk_full` (507, agent RPC refused: the Volume is full).
 *
 * ---- v4 ------------------------------------------------------------------
 * Auth: every `/api/*` route also accepts `Authorization: Bearer agc_…`
 * (personal API key, `@alchemy/shared/api-keys`), with the key's scope
 * intersected with the user's live access. Routes marked (session) refuse
 * API keys with 403 `session_required`. The browser WS also accepts
 * `?ticket=wst_…` from `POST /api/ws-ticket`.
 *
 *   GET    /api/account                          -> AccountDto                              (session or key)
 *   GET    /api/account/api-keys …               -> see `@alchemy/shared/api-keys`          (session)
 *   POST   /api/ws-ticket  WsTicketInput         -> WsTicketResponse                        (any access to the server)
 *   GET    /api/openapi.json                     -> OpenAPI 3.1 (generated from `@alchemy/shared/openapi` API_ROUTES) (public)
 *   GET    /api/account/sftp …                   -> see `@alchemy/shared/sftp`              (session)
 *   GET    /api/servers/:id/sftp                 -> SftpServerInfoDto                       [files.read]   (F9)
 *   GET    /api/servers/:id/backups              -> BackupsResponse (merged local + remote; works while hibernated) [backups] (F2)
 *   POST   /api/servers/:id/backups  CreateBackupInput -> BackupRecordDto                  [backups]
 *   POST   /api/servers/:id/backups/:backupId/offsite -> BackupRecordDto (copy a local backup offsite) [backups]
 *   GET    /api/servers/:id/backups/:backupId/download -> 302 presigned GET (remote copies) [backups]
 *   POST   /api/servers/:id/backups/:backupId/restore  -> { ok } (remote-only: fetch, then restore; 409 `agent_offline` while hibernated) [backups]
 *   DELETE /api/servers/:id/backups/:backupId?scope=local|remote|all -> { ok }            [backups]
 *   GET    /api/subdomains/:label/available      -> SubdomainAvailability                   (signed in) (F5)
 *   GET/POST/DELETE /api/servers/:id/domains …   -> see `@alchemy/shared/domains`           [settings]
 *   GET    /api/servers/:id/modpacks/search …    -> see `@alchemy/shared/modpacks`          [mods]     (F6)
 *   GET    /api/servers/:id/mods/search?source=hangar|spiget|modrinth                       [mods]     (F6)
 *   GET    /api/catalog/minecraft/versions?type= -> MinecraftVersionsResponse               (public)   (F7)
 *   GET/POST /api/servers/:id/version            -> see `@alchemy/shared/versions`          [settings (+ power for POST)]
 *   GET/POST/DELETE /api/servers/:id/worlds …    -> see `@alchemy/shared/worlds`            [files.read / files.write + power] (F8)
 *   GET    /api/account/trial                    -> TrialStatusDto                          (signed in) (F10)
 *   GET    /api/servers/:id/metrics?range=&series= -> MetricsResponse                       [console.read] (F11)
 *   GET    /api/public/servers/:label …          -> see `@alchemy/shared/public-status`     (public)   (F12)
 *   GET    /api/admin/fleet …                    -> see `@alchemy/shared/fleet`             (operator: ADMIN_EMAILS) (F4)
 *   PATCH  /api/servers/:id  { subdomain, publicStatus, extraPorts, sftpEnabled } -> GameServerDto [settings]
 *          (F5/F12/F13/F9; DNS, firewall and port changes queue a network redeploy:
 *           a `redeploy` job with `scope: "network"` that keeps the VM's running state)
 * v4 error codes: `session_required` (403), `offsite_disabled` (409),
 * `backup_slots_full` (409), `agent_offline` (409), `subdomain_taken` (409),
 * `domain_limit` (409), `turnstile_failed` (400), `trial_unavailable` (403,
 * details: { reason }), `trial_exhausted` (402), `email_unverified` (403),
 * `version_unsupported` (400), `downgrade_requires_confirmation` (409),
 * `preflight_failed` (409, details: ModpackPreflight), `ports_invalid`
 * (400, details: ExtraPortsError), `sftp_unavailable` (409),
 * `game_must_be_stopped` (409).
 *
 * ---- v5 ------------------------------------------------------------------
 * (Registry entries: `V5_ROUTES` in `@alchemy/shared/openapi`.)
 *   GET    /api/plans/availability               -> PlanAvailabilityResponse                (public)   (B3, `@alchemy/shared/availability`)
 *   POST   /api/waitlist  JoinWaitlistInput      -> JoinWaitlistResponse                    (public)   (B3/M5)
 *   GET    /api/admin/waitlist                   -> WaitlistResponse                        (operator)
 *   GET    /api/admin/capacity                   -> CapacityGaugeDto                        (operator) (B5)
 *   GET    /api/legal                            -> LegalIndexDto                           (public)   (B6, `@alchemy/shared/legal`)
 *   POST   /api/account/consent AcceptTermsInput -> AccountDto                              (session)  (B6)
 *   GET    /api/account/export                   -> AccountExportDto                        (session)  (H7; also while deletion is pending)
 *   GET    /api/account/deletion                 -> AccountDeletionStatusDto                (session)  (H7, `@alchemy/shared/account-deletion`)
 *   POST   /api/account/deletion RequestAccountDeletionInput -> AccountDeletionStatusDto  (session)
 *   DELETE /api/account/deletion                 -> AccountDeletionStatusDto                (session)  (cancel during the grace period)
 *   POST   /api/servers/:id/eula  AcceptEulaInput -> GameServerDto                          [power]    (B7)
 *   POST   /api/servers  { acceptEula, staticIp } (B7: `acceptEula: true` required for games with an `eula`; B2: add-on, default false)
 *   PATCH  /api/servers/:id  { staticIp }        -> GameServerDto  [settings + billing]  (B2; queues a network redeploy that
 *          creates or deletes the Floating IP, so the address changes once; turning it off also turns autoWake off)
 * Clients send `X-Alchemy-Client-Capabilities: plans-v5` (REST) and
 * `?caps=plans-v5` (WS); see {@link dtoForClient}.
 * v5 error codes: `plan_not_sellable` (400, checkout/create with a
 * non-sellable plan), `not_sellable` (as `plan_change_invalid` details
 * code), `capacity_unavailable` (409, details: CapacityUnavailableDetails),
 * `eula_required` (400 on create; 409 on start/restart/redeploy/reinstall/
 * version change of a server whose EULA is not accepted; details:
 * { eula: GameEula }), `static_ip_required` (409, enabling autoWake
 * without the add-on), `static_ip_unavailable` (409, trial servers),
 * `consent_required` (400 at sign-up, 403 on create/checkout/plan/
 * staticIp; details: { version }), `consent_outdated` (409, accepting a
 * version that is not current), `deletion_pending` (403), `servers_busy`
 * (409), `confirmation_mismatch` (400), `waitlist_invalid` (400).
 *
 * ---- v6 ------------------------------------------------------------------
 * (Registry entries: `V6_ROUTES` in `@alchemy/shared/openapi`.)
 *   GET    /api/status                           -> PlatformStatusDto                       (public)   (L12/M16, `@alchemy/shared/observability`)
 *   GET    /api/account/sessions                 -> AccountSessionsResponse                 (session)  (L8, `@alchemy/shared/account-security`)
 *   DELETE /api/account/sessions/:sessionId      -> { ok }                                  (session)
 *   POST   /api/account/sessions/revoke-others   -> RevokeOtherSessionsResponse             (session)
 *   GET    /api/account/audit?format=json|csv    -> AccountAuditResponse | text/csv         (session)  (L8)
 *   Password reset and 2FA are Better Auth routes under /api/auth/* (U6/L8).
 *   POST /api/servers/:id/notifications accepts `kind: "slack"` (F1).
 * Internal (no session; `Authorization: Bearer <METRICS_TOKEN>`, 404 when unset):
 *   GET    /internal/metrics                     -> Prometheus text format (OBS-2/L13)
 * v6 error codes: none new (`not_found` for a foreign session id).
 *
 * ---- v7 ------------------------------------------------------------------
 * (Registry entries: `V7_ROUTES` in `@alchemy/shared/openapi`; the server
 * lane appends them to `API_ROUTES` when it mounts them.)
 *   GET    /api/servers/:id/crashes              -> CrashIncidentsResponse                  [console.read] (P1, `@alchemy/shared/crashes`)
 *   GET    /api/servers/:id/files/search?root=&name=&content=&limit= -> FsSearchResult      [files.read]   (P7, `@alchemy/shared/file-search`)
 *   GameServerDto.lastCrash (P1). Schedule templates (P2) are client-side
 *   only (`@alchemy/shared/schedule-templates`).
 * Internal: waker requests authenticated with a token derived from
 * WAKER_TOKEN_PREVIOUS get the response header WAKER_TOKEN_STALE_HEADER (L3b).
 * v7 error codes: none new for clients (`agent_outdated` for `fs.search`
 * on agents without "fs-search"; a host-key mismatch fails the job with
 * errorClass "internal" and the log code `host_key_mismatch`, L5).
 *
 * Errors: non-2xx with body `ApiError`. v2 error codes: `forbidden` (missing
 * permission), `agent_outdated` (409, agent lacks an AGENT_FEATURE),
 * `plan_change_invalid` (400, details: { code: PlanChangeErrorCode }),
 * `upload_limit` (429, too many concurrent uploads), `mods_unsupported`
 * (409, server type cannot load mods), `invite_invalid` (404/410).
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

export const AutoWakeSchema = z.object({
	/** Wake the server when a player tries to join while hibernated (F1). */
	enabled: z.boolean(),
});
export type AutoWake = z.infer<typeof AutoWakeSchema>;

/** `GameServerDto.eula` (v5 B7). */
export const ServerEulaDtoSchema = z.object({
	acceptedAt: z.string().nullable(),
	/** User id of whoever accepted; null before acceptance. */
	acceptedBy: z.string().nullable(),
	required: z.boolean(),
	/** EULA link (`GameEula.url`). */
	url: z.string(),
});
export type ServerEulaDto = z.infer<typeof ServerEulaDtoSchema>;

/** Whether a server DTO has a stable address (absent `staticIp` = pre-v5 = yes). */
export function hasStaticIp(dto: { staticIp?: boolean }): boolean {
	return dto.staticIp !== false;
}

/**
 * v5 B2: `statusMessage` of a running server whose Static IP add-on was
 * turned on or off. The Floating IP is part of the VM's boot config, so
 * the change applies with a hibernate + wake (the server restarts).
 */
export const STATIC_IP_RESTART_MESSAGE =
	"Restarting to apply the Static IP change";

/** Whether a PATCH / add-on change restarts the server (see above). */
export function staticIpRestartQueued(dto: {
	statusMessage?: string | null;
}): boolean {
	return dto.statusMessage === STATIC_IP_RESTART_MESSAGE;
}

export const GameServerDtoSchema = z.object({
	/**
	 * What the calling user may do (F5). Always set by v2 APIs; absent from
	 * older APIs, which only return owned servers — use `serverAccess(dto)`
	 * from `@alchemy/shared/permissions` to read it.
	 */
	access: ServerAccessSchema.optional(),
	agentConnected: z.boolean(),
	// ---- v4 (all optional: absent from older APIs) ----------------------
	/** The agent's build differs from the current bundle (F4); a redeploy updates it. */
	agentOutdated: z.boolean().optional(),
	autoHibernate: z.object({
		enabled: z.boolean(),
		idleMinutes: z.number().int().min(5).max(1440),
	}),
	/** Wake-on-connect setting (F1). Absent from pre-v2 APIs (= disabled). */
	autoWake: AutoWakeSchema.optional(),
	billing: z.object({
		currentPeriodEnd: z.string().nullable(),
		mode: z.enum(["subscription", "usage", "free"]),
		subscriptionId: z.string().nullable(),
	}),
	/** Public address players connect to, e.g. "mc-abc123.play.example.com:25565" or "1.2.3.4:25565". */
	connectAddress: z.string().nullable(),
	createdAt: z.string(),
	/**
	 * v5 B7: EULA state for games with an `eula`; absent for other games and
	 * from older APIs. `required`: the operator must accept before the next
	 * user-initiated start, restart, redeploy or reinstall.
	 */
	eula: ServerEulaDtoSchema.nullable().optional(),
	/** Extra port allocations (F13). */
	extraPorts: z.array(ExtraPortSchema).optional(),
	gameId: GameIdSchema,
	hostname: z.string().nullable(),
	id: z.string(),
	ipv4: z.string().nullable(),
	ipv6: z.string().nullable(),
	/**
	 * v7 P1: newest crash incident (summary; details from
	 * `GET /api/servers/:id/crashes`). Only sent to callers with
	 * `console.read`; null when none in the last CRASH_INCIDENT_TTL_DAYS,
	 * absent from older APIs.
	 */
	lastCrash: CrashSummaryDtoSchema.nullable().optional(),
	lastSeenAt: z.string().nullable(),
	location: LocationIdSchema,
	name: z.string(),
	/**
	 * Target plan of an in-progress plan change (F6): set when the change is
	 * accepted, cleared once the redeploy with the new plan succeeded.
	 */
	pendingPlanId: PlanIdSchema.nullable().optional(),
	planId: PlanIdSchema,
	/** `<label|slug>.<GS_DNS_ZONE>` when the platform has a DNS zone (F5). */
	platformHostname: z.string().nullable().optional(),
	powerState: PowerStateSchema.nullable(),
	/** Public status page settings (F12); the page lives at `/s/<subdomain>`. */
	publicStatus: PublicStatusSettingsSchema.optional(),
	/** SFTP enabled for this server (F9). */
	sftpEnabled: z.boolean().optional(),
	/** DNS-safe short id, also the Alchemy stage suffix (`gs-<slug>`). */
	slug: z.string(),
	/**
	 * v5 B2: the Static IP + wake-on-connect add-on. False: no Floating IP,
	 * the connect address may change on every wake and autoWake is off.
	 * Absent from older APIs (= true: every pre-v5 server has a Floating IP).
	 */
	staticIp: z.boolean().optional(),
	/**
	 * v5 B2 (subscription billing): the add-on was chosen at create but its
	 * own checkout is still unpaid; PATCH { staticIp: true } returns the
	 * checkout URL (402). Only present when true.
	 */
	staticIpPending: z.boolean().optional(),
	status: ServerStatusSchema,
	statusMessage: z.string().nullable(),
	/** Vanity label (F5); null when unset. */
	subdomain: z.string().nullable().optional(),
	/** Set for free-trial servers (F10). */
	trial: z
		.object({
			/**
			 * When the server will be deleted for inactivity; set from the
			 * warning on (TRIAL.deletionWarningDays before), null otherwise.
			 */
			deletionScheduledAt: z.string().nullable(),
			/** The owner's remaining free running hours (shared by their trial servers). */
			freeHoursRemaining: z.number().min(0),
		})
		.nullable()
		.optional(),
	updatedAt: z.string(),
	/** User overrides for game variables. Secret values are masked as "••••••". */
	variables: z.record(z.string(), z.string()),
});
export type GameServerDto = z.infer<typeof GameServerDtoSchema>;

export const CreateServerInputSchema = z.object({
	/**
	 * v5 B7: the caller accepts the game's EULA (`GameDefinition.eula`);
	 * required for such games (400 `eula_required` otherwise), ignored for
	 * others. Stored as `eulaAcceptedAt` / `eulaAcceptedBy`.
	 */
	acceptEula: z.literal(true).optional(),
	gameId: GameIdSchema,
	location: LocationIdSchema,
	name: z.string().trim().min(2).max(48),
	planId: PlanIdSchema,
	/**
	 * v5 B2: add the Static IP + wake-on-connect add-on (billed with the
	 * plan). Absent = false. Refused for trial servers.
	 */
	staticIp: z.boolean().optional(),
	/**
	 * v4 F10: create a free-trial server (`planId` must be `TRIAL.planId`,
	 * the game in `TRIAL.games`); 403 `trial_unavailable` otherwise.
	 */
	trial: z.boolean().default(false),
	/** v4: Cloudflare Turnstile token; required for trial servers when Turnstile is configured. */
	turnstileToken: TurnstileTokenSchema.optional(),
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
	autoWake: AutoWakeSchema.optional(),
	/** v4 F13: the full list (replaces the current one). */
	extraPorts: z.array(ExtraPortInputSchema).max(10).optional(),
	name: z.string().trim().min(2).max(48).optional(),
	/** v4 F12: requires a subdomain when enabling. */
	publicStatus: PublicStatusSettingsSchema.optional(),
	/** v4 F9. */
	sftpEnabled: z.boolean().optional(),
	/**
	 * v5 B2: toggle the Static IP add-on (also needs `billing`). Off also
	 * turns autoWake off; a network redeploy creates/deletes the Floating IP.
	 */
	staticIp: z.boolean().optional(),
	/** v4 F5: claim a vanity label, or null to release it. */
	subdomain: SubdomainSchema.nullable().optional(),
	variables: z.record(z.string(), z.string()).optional(),
});
export type UpdateServerInput = z.infer<typeof UpdateServerInputSchema>;

/** POST /api/servers/:id/eula (v5 B7) [power]: accept the game's EULA. */
export const AcceptEulaInputSchema = z.object({
	accept: z.literal(true),
});
export type AcceptEulaInput = z.infer<typeof AcceptEulaInputSchema>;

/** POST /api/servers/:id/plan (F6). */
export const ChangePlanInputSchema = z.object({
	planId: PlanIdSchema,
});
export type ChangePlanInput = z.infer<typeof ChangePlanInputSchema>;

export const ChangePlanResponseSchema = z.object({
	/**
	 * How the change is applied: "immediate" (hibernated server: the next
	 * wake uses the new plan), "redeploy" (VM replaced now via a redeploy
	 * job), "hibernate_then_redeploy" (Volume grows: hibernate, then
	 * redeploy so the Volume is resized while detached).
	 */
	apply: z.enum(["immediate", "redeploy", "hibernate_then_redeploy"]),
	/** Polar subscription updated (subscription mode); proration per Polar default. */
	billingUpdated: z.boolean(),
	server: GameServerDtoSchema,
});
export type ChangePlanResponse = z.infer<typeof ChangePlanResponseSchema>;

/** POST /api/servers/:id/checkout (F7c). */
export const CheckoutResponseSchema = z.object({
	checkoutUrl: z.string(),
	server: GameServerDtoSchema,
});
export type CheckoutResponse = z.infer<typeof CheckoutResponseSchema>;

/** GET /api/servers/:id/activity entry; `actor` resolves `userId` (F5). */
export const ActivityEntryDtoSchema = z.object({
	actor: z
		.object({
			email: z.string().nullable(),
			id: z.string(),
			name: z.string(),
		})
		.nullable()
		.optional(),
	/** v4 F3: who acted (absent from older entries = "user" when `userId`, else "system"). */
	actorType: ActorTypeSchema.optional(),
	createdAt: z.string(),
	id: z.string(),
	/**
	 * v6 L8: client IP of the request (cleared after
	 * `ACTIVITY_IP_RETENTION_DAYS`). Only sent to the server owner and to
	 * the actor themselves; absent from older APIs and system entries.
	 */
	ip: z.string().nullable().optional(),
	/** v4 F3: the API key used (`actorType: "api_key"`). */
	keyId: z.string().nullable().optional(),
	message: z.string(),
	metadata: z.record(z.string(), z.unknown()),
	type: z.string(),
	/** v6 L8: User-Agent of the request (same visibility and retention as `ip`). */
	userAgent: z.string().nullable().optional(),
	userId: z.string().nullable(),
});
export type ActivityEntryDto = z.infer<typeof ActivityEntryDtoSchema>;

/** GET /api/servers/:id/players/lists (F3): parsed list files (missing file = []). */
export const PlayerListsResponseSchema = z.object({
	lists: z.array(
		z.object({
			entries: z.array(
				z.object({
					/** Extra info: op level, ban reason/expiry, … */
					detail: z.string().nullable(),
					name: z.string(),
					uuid: z.string().nullable(),
				})
			),
			key: z.string(),
			label: z.string(),
			path: z.string(),
		})
	),
});
export type PlayerListsResponse = z.infer<typeof PlayerListsResponseSchema>;

/** Per-user concurrent multipart uploads (F7a). */
export const MAX_CONCURRENT_UPLOADS_PER_USER = 3;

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

export const ProvisionJobStatusSchema = z.enum([
	"queued",
	"running",
	"succeeded",
	"failed",
	"canceled",
]);
export type ProvisionJobStatus = z.infer<typeof ProvisionJobStatusSchema>;

/**
 * Coarse cause of a failed job (v3 H7), safe to show to every member
 * (the raw error and log are `settings`-only).
 */
export const JobErrorClassSchema = z.enum([
	/** Hetzner refused: quota, server type or location unavailable. */
	"provider_capacity",
	/** Hetzner API rate limit (429). */
	"provider_rate_limited",
	/** Hetzner API or network error. */
	"provider_error",
	/** The agent did not connect / the deploy timed out. */
	"timeout",
	/** The job was canceled or aborted (drain, delete). */
	"canceled",
	"internal",
]);
export type JobErrorClass = z.infer<typeof JobErrorClassSchema>;

/** Bytes of the log tail stored and returned with a job summary (v3 H8). */
export const JOB_LOG_TAIL_BYTES = 4 * 1024;

/** GET /api/servers/:id/jobs item (v3 H7/H8): no raw log, visible to every member. */
export const JobSummaryDtoSchema = z.object({
	action: ProvisionActionSchema,
	attempts: z.number(),
	createdAt: z.string(),
	errorClass: JobErrorClassSchema.optional(),
	finishedAt: z.string().nullable(),
	id: z.string(),
	/**
	 * Last ~JOB_LOG_TAIL_BYTES of the redacted log. Only included for
	 * callers with `settings` (or the owner); absent otherwise.
	 */
	logTail: z.string().optional(),
	/**
	 * v4: "network" = a `redeploy` that only reconciles DNS/firewall/ports
	 * and keeps the VM's running state (GS_RUNNING mirrors the current
	 * status); absent = a full job.
	 */
	scope: z.enum(["network"]).optional(),
	serverId: z.string(),
	startedAt: z.string().nullable(),
	status: ProvisionJobStatusSchema,
});
export type JobSummaryDto = z.infer<typeof JobSummaryDtoSchema>;

/** GET /api/servers/:id/jobs/:jobId (v3 H7) [settings]: the full redacted log. */
export const JobDetailDtoSchema = JobSummaryDtoSchema.extend({
	error: z.string().nullable(),
	log: z.string(),
});
export type JobDetailDto = z.infer<typeof JobDetailDtoSchema>;

export const JobsResponseSchema = z.object({
	jobs: z.array(JobSummaryDtoSchema),
});
export type JobsResponse = z.infer<typeof JobsResponseSchema>;

/**
 * Pre-v3 job DTO (full log for every member). Kept for older clients; v3
 * APIs return {@link JobSummaryDto} from `/jobs` and {@link JobDetailDto}
 * from `/jobs/:jobId`.
 */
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
	status: ProvisionJobStatusSchema,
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
	/**
	 * Job progress. v3 H7: `logAppend` carries redacted log lines only for
	 * sockets with `settings` (or the owner); other sockets receive the
	 * status change with `logAppend: ""`.
	 */
	z.object({
		jobId: z.string(),
		logAppend: z.string(),
		status: z.string(),
		type: z.literal("job"),
	}),
	z.object({ backup: BackupSchema, type: z.literal("backup") }),
	z.object({ message: z.string(), type: z.literal("error") }),
	/** Player list changed (F3); only sent to sockets with the `players` permission. */
	z.object({ players: PlayersSnapshotSchema, type: z.literal("players") }),
	/** A schedule changed or its run progressed (F2); `schedules` permission only. */
	z.object({ schedule: ScheduleDtoSchema, type: z.literal("schedule") }),
	/**
	 * The caller's access changed (F5). With `access: null` the membership
	 * was removed: the server closes the socket (code 4403) right after.
	 */
	z.object({
		access: ServerAccessSchema.nullable(),
		type: z.literal("access"),
	}),
	/**
	 * Disk usage crossed a threshold (v3 H9, agents with "disk-events");
	 * `level: null` once usage fell back below every threshold. Sent to
	 * every socket of the server.
	 */
	z.object({
		at: z.string(),
		level: DiskLevelSchema.nullable(),
		type: z.literal("disk"),
		usedPct: z.number(),
	}),
	/**
	 * v4 F2: a backup record changed (created, uploading/uploaded offsite,
	 * fetched, deleted with `deleted: true`); `backups` permission only.
	 * The v2 `backup` frame is still sent for local backup progress.
	 */
	z.object({
		deleted: z.boolean().default(false),
		record: BackupRecordDtoSchema,
		type: z.literal("backupRecord"),
	}),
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

// ---------------------------------------------------------------------------
// Health (v3 H12)
// ---------------------------------------------------------------------------

/** GET /health/live. */
export const HealthLiveDtoSchema = z.object({ ok: z.literal(true) });
export type HealthLiveDto = z.infer<typeof HealthLiveDtoSchema>;

const LoopHealthSchema = z.object({
	/** ISO time of the loop's last completed tick; null before the first. */
	lastTickAt: z.string().nullable(),
});

/**
 * GET /health/ready. `ok` is false (HTTP 503) when Mongo is unreachable or
 * any loop's last tick is older than 3x its interval, or while draining.
 */
export const HealthReadyDtoSchema = z.object({
	agents: z.object({
		connected: z.number().int().min(0),
		unreachable: z.number().int().min(0),
	}),
	/** Servers whose agent build is older than the current bundle (F4); absent until F4 ships. */
	agentsOutdated: z.number().int().min(0).optional(),
	/** SIGTERM received: the provisioner stopped claiming and waits for running jobs. */
	draining: z.boolean(),
	mongo: z.object({
		latencyMs: z.number().nullable(),
		ok: z.boolean(),
	}),
	ok: z.boolean(),
	provisioner: LoopHealthSchema.extend({
		/** Age of the oldest queued job in seconds; null when none is queued. */
		oldestQueuedAgeSec: z.number().nullable(),
		queued: z.number().int().min(0),
		running: z.number().int().min(0),
	}),
	scheduler: LoopHealthSchema,
	/** Alchemy state backend and its last backup (H13); `lastBackupAt` null when unknown. */
	state: z.object({
		kind: z.string(),
		lastBackupAt: z.string().nullable(),
	}),
	usage: z.object({
		/** Usage records not reported to Polar for over an hour. */
		pendingOlderThan1h: z.number().int().min(0),
	}),
	/** Seconds since each location's waker last polled. */
	wakers: z.record(z.string(), z.number()),
});
export type HealthReadyDto = z.infer<typeof HealthReadyDtoSchema>;

// ---------------------------------------------------------------------------
// Notifications (v3 F1); inputs live in `@alchemy/shared/notifications`
// ---------------------------------------------------------------------------

export const NotificationChannelDtoSchema = z.object({
	createdAt: z.string(),
	/**
	 * "too_many_failures" when auto-disabled after NOTIFICATION_MAX_FAILURES;
	 * "creator_lost_permission" when the member who added it lost access.
	 */
	disabledReason: z
		.enum(["too_many_failures", "creator_lost_permission"])
		.nullable(),
	enabled: z.boolean(),
	events: z.array(NotificationEventSchema),
	/** Consecutive failed deliveries (reset by a success or re-enabling). */
	failCount: z.number().int().min(0),
	id: z.string(),
	kind: NotificationKindSchema,
	lastDeliveredAt: z.string().nullable(),
	lastError: z.string().nullable(),
	name: z.string().nullable(),
	serverId: z.string(),
	/** `maskNotificationTarget(kind, target)`; the stored target is encrypted and never returned. */
	targetPreview: z.string(),
	updatedAt: z.string(),
});
export type NotificationChannelDto = z.infer<
	typeof NotificationChannelDtoSchema
>;

export const NotificationChannelsResponseSchema = z.object({
	channels: z.array(NotificationChannelDtoSchema),
});
export type NotificationChannelsResponse = z.infer<
	typeof NotificationChannelsResponseSchema
>;

export const CreateNotificationChannelResponseSchema = z.object({
	channel: NotificationChannelDtoSchema,
	/**
	 * Webhook channels: the signing secret (`whsec_…`), returned only once.
	 * Null for other kinds.
	 */
	signingSecret: z.string().nullable(),
});
export type CreateNotificationChannelResponse = z.infer<
	typeof CreateNotificationChannelResponseSchema
>;

/** POST /api/servers/:id/notifications/:nid/test. */
export const NotificationTestResponseSchema = z.object({
	error: z.string().nullable(),
	ok: z.boolean(),
});
export type NotificationTestResponse = z.infer<
	typeof NotificationTestResponseSchema
>;

// ---------------------------------------------------------------------------
// Platform features and account (v4)
// ---------------------------------------------------------------------------

/**
 * `CatalogResponse.features` (v4): which optional platform services are
 * configured, so clients hide what is unavailable. Absent from older APIs
 * (= every v4 feature off).
 */
export const CatalogFeaturesSchema = z.object({
	/**
	 * v7: the AI assistant is configured (GOOGLE_GENERATIVE_AI_API_KEY set).
	 * Absent from older APIs (= unknown; clients keep the assistant visible
	 * and surface its `ai_unavailable` error).
	 */
	assistant: z.boolean().optional(),
	/** CF_API_KEY is set: CurseForge modpack search. */
	curseforge: z.boolean(),
	/** `<label>.<zone>` suffix shown in the subdomain field; null without a zone. */
	dnsZone: z.string().nullable(),
	// ---- v5 (optional: absent from older APIs) -----------------------------
	/** `LEGAL_VERSION` users must have accepted (B6, `@alchemy/shared/legal`). */
	legalVersion: z.string().optional(),
	/** BACKUP_S3_* complete. */
	offsiteBackups: z.boolean(),
	/** Public status pages (needs a DNS zone for labels). */
	publicStatus: z.boolean(),
	/** SFTP available on paid plans. */
	sftp: z.boolean(),
	/** The Static IP add-on can be bought (B2); false when wakers are off. */
	staticIpAddon: z.boolean().optional(),
	/** Public platform status page (M16), e.g. https://status.example.com. */
	statusPageUrl: z.string().url().nullable().optional(),
	/** H8: SUPPORT_DISCORD_URL. */
	supportDiscordUrl: z.string().url().nullable().optional(),
	/** H8: SUPPORT_EMAIL. */
	supportEmail: z.string().nullable().optional(),
	/** Free trials are offered (`TRIAL_ENABLED` not "0"). */
	trial: z.boolean(),
	/** NEXT_PUBLIC_TURNSTILE_SITE_KEY-equivalent served by the API (null = no widget). */
	turnstileSiteKey: z.string().nullable(),
	/** GS_DNS_ZONE configured: vanity subdomains + custom domains. */
	vanityDomains: z.boolean(),
	/** Sold-out plans and coming-soon regions offer the waitlist (B3/M5). */
	waitlist: z.boolean().optional(),
});
export type CatalogFeatures = z.infer<typeof CatalogFeaturesSchema>;

/** `GET /api/account`. */
export const AccountDtoSchema = z.object({
	/** v5 B6: legal consent; absent from older APIs. */
	consent: ConsentStatusDtoSchema.optional(),
	/** v5 H7: pending account deletion; absent from older APIs (= none). */
	deletion: AccountDeletionStatusDtoSchema.optional(),
	/** Listed in ADMIN_EMAILS (shows /admin). */
	isAdmin: z.boolean(),
	/** v6 L8: two-factor state; absent from older APIs (= 2FA unavailable). */
	security: AccountSecurityDtoSchema.optional(),
	trial: TrialStatusDtoSchema,
	user: z.object({
		email: z.string(),
		emailVerified: z.boolean(),
		id: z.string(),
		name: z.string(),
	}),
});
export type AccountDto = z.infer<typeof AccountDtoSchema>;

/** Version of the {@link AccountExportDto} layout. */
export const ACCOUNT_EXPORT_FORMAT_VERSION = 1;

/**
 * `GET /api/account/export` (v5 H7, session): everything the platform
 * stores about the caller, as one JSON document (sent with
 * `Content-Disposition: attachment; filename="alchemy-account-<id>.json"`).
 * Secrets never appear: variables are masked as in `GameServerDto`, API
 * keys and notification targets only as their previews.
 */
export const AccountExportDtoSchema = z.object({
	account: z.object({
		createdAt: z.string(),
		email: z.string(),
		emailVerified: z.boolean(),
		id: z.string(),
		name: z.string(),
		termsAcceptedAt: z.string().nullable(),
		termsVersion: z.string().nullable(),
	}),
	/** Activity entries of owned servers and the caller's own actions elsewhere. */
	activity: z.array(ActivityEntryDtoSchema.extend({ serverId: z.string() })),
	apiKeys: z.array(ApiKeyDtoSchema),
	billing: z.object({
		/** Polar customer id, when one exists. */
		customerId: z.string().nullable(),
		subscriptions: z.array(
			z.object({
				currentPeriodEnd: z.string().nullable(),
				id: z.string(),
				serverId: z.string().nullable(),
				status: z.string(),
			})
		),
	}),
	exportedAt: z.string(),
	formatVersion: z.literal(ACCOUNT_EXPORT_FORMAT_VERSION),
	/** Servers shared with the caller (owner servers are in `servers`). */
	memberships: z.array(
		z.object({
			permissions: z.array(GrantablePermissionSchema),
			role: MemberRoleSchema,
			serverId: z.string(),
			serverName: z.string(),
		})
	),
	notificationChannels: z.array(NotificationChannelDtoSchema),
	/** Owned servers (including deleted ones still on record). */
	servers: z.array(GameServerDtoSchema),
	trial: TrialStatusDtoSchema,
});
export type AccountExportDto = z.infer<typeof AccountExportDtoSchema>;

// ---------------------------------------------------------------------------
// Client capabilities (v5): gate values older clients would reject
// ---------------------------------------------------------------------------

/**
 * Request header (REST) listing what the client understands, comma
 * separated. Browsers cannot set WS headers, so the WS URL carries the
 * same list as `?caps=`.
 */
export const CLIENT_CAPABILITIES_HEADER = "X-Alchemy-Client-Capabilities";
export const CLIENT_CAPABILITIES_QUERY = "caps";

export const CLIENT_CAPABILITIES = [
	/** Parses every v5 plan id (`colossus`). */
	"plans-v5",
] as const;
export const ClientCapabilitySchema = z.enum(CLIENT_CAPABILITIES);
export type ClientCapability = z.infer<typeof ClientCapabilitySchema>;

/** Every capability this build of the contract understands (what clients send). */
export const CURRENT_CLIENT_CAPABILITIES: readonly ClientCapability[] =
	CLIENT_CAPABILITIES;

/** `"plans-v5"` header / query value for {@link CURRENT_CLIENT_CAPABILITIES}. */
export function formatClientCapabilities(
	capabilities: readonly ClientCapability[] = CURRENT_CLIENT_CAPABILITIES
): string {
	return capabilities.join(",");
}

/** Parse a header / query value; unknown entries are ignored. */
export function parseClientCapabilities(
	raw: string | null | undefined
): Set<ClientCapability> {
	const result = new Set<ClientCapability>();
	for (const part of (raw ?? "").split(",")) {
		const parsed = ClientCapabilitySchema.safeParse(part.trim());
		if (parsed.success) {
			result.add(parsed.data);
		}
	}
	return result;
}

/**
 * A server DTO as a client with `capabilities` can parse. Without
 * `plans-v5` (native and extension builds before v5, which parse WS
 * frames with the old `PlanIdSchema`), `planId` and `pendingPlanId` are
 * mapped through `legacyPlanId` (`colossus` → `titan`). The server MUST
 * apply this to every WS frame carrying a `GameServerDto` and SHOULD
 * apply it to REST responses.
 */
export function dtoForClient(
	dto: GameServerDto,
	capabilities: ReadonlySet<ClientCapability>
): GameServerDto {
	if (capabilities.has("plans-v5")) {
		return dto;
	}
	const planId = legacyPlanId(dto.planId);
	const pendingPlanId =
		dto.pendingPlanId === null || dto.pendingPlanId === undefined
			? dto.pendingPlanId
			: legacyPlanId(dto.pendingPlanId);
	if (planId === dto.planId && pendingPlanId === dto.pendingPlanId) {
		return dto;
	}
	return { ...dto, pendingPlanId, planId };
}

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
	/**
	 * v3 H4: "1" lets the game container open outbound SMTP (tcp/25, 465,
	 * 587); anything else (default) drops it in the egress rules.
	 */
	GS_ALLOW_SMTP: z.enum(["0", "1"]).optional(),
	/** Public base URL of the API server the agent dials (https://api.example.com). */
	GS_CONTROL_PLANE_URL: z.string().url(),
	/** Optional Hetzner DNS zone name for `<slug>.<zone>` records (e.g. "play.example.com"). */
	GS_DNS_ZONE: z.string().optional(),
	/**
	 * v4 F13: extra public ports, `"19132/udp,8100/tcp"` (`formatExtraPortsEnv`
	 * in `@alchemy/shared/ports`); opened on the Firewall. Empty/absent = none.
	 */
	GS_EXTRA_PORTS: z
		.string()
		.regex(EXTRA_PORTS_ENV_PATTERN)
		.or(z.literal(""))
		.optional(),
	/**
	 * v5 B4: numeric id of the game's shared Firewall from the CustomerBase
	 * stack (label `alchemy-game-cloud/game=<id>`). Set: the Server uses
	 * `firewalls: [{ id }]` and the stack declares no Firewall of its own
	 * (a per-server one left by an older deploy is deleted after the switch).
	 * Absent: the pre-v5 per-server Firewall. With GS_EXTRA_PORTS or
	 * GS_SFTP_ENABLED=1 the stack adds a small per-server Firewall holding
	 * only those ports (counted by the capacity gauge).
	 */
	GS_FIREWALL_ID: z
		.string()
		.regex(/^[1-9]\d{0,11}$/)
		.optional(),
	GS_GAME_ID: GameIdSchema,
	/**
	 * v7 L5: "1" = inject a deterministic SSH host key through cloud-config
	 * and pin it (the provisioner sets it when the control plane has
	 * `INFRA_HOST_KEYS=1`). Changing it replaces the VM, so it takes effect
	 * on the next replace or wake. Absent/"0" = unpinned (pre-v7).
	 */
	GS_HOST_KEYS: z.enum(["0", "1"]).optional(),
	/**
	 * v4 F5: vanity label; with GS_DNS_ZONE the stack adds `<label>.<zone>`
	 * A/AAAA records next to the slug's (and `_minecraft._tcp.<label>` SRV
	 * for Minecraft Java, also for the slug name). Absent = slug only.
	 */
	GS_HOSTNAME_LABEL: SubdomainSchema.optional(),
	/**
	 * v5 H2: Hetzner image (name or numeric snapshot id) for the VM; absent
	 * = "ubuntu-24.04". The golden snapshot from the CustomerBase stack.
	 */
	GS_IMAGE: z
		.string()
		.regex(/^[a-z0-9][a-z0-9._-]{0,62}$/)
		.optional(),
	GS_LOCATION: LocationIdSchema,
	GS_PLAN_ID: PlanIdSchema,
	/** "true" to run the VM, "false" to hibernate (only Volume/IP/Firewall are kept). */
	GS_RUNNING: z.enum(["true", "false"]),
	GS_SERVER_ID: z.string().min(1),
	/**
	 * v5 B3: Hetzner server type override for this deploy, used only for a
	 * capacity fallback wake (a CPX type with the plan's RAM in the same
	 * location). Absent = the plan's `hetznerServerType`.
	 */
	GS_SERVER_TYPE: z
		.string()
		.regex(/^[a-z]{2,4}\d{1,3}$/)
		.optional(),
	/** v4 F9: "1" opens SFTP_PORT (2022/tcp) on the Firewall. */
	GS_SFTP_ENABLED: z.enum(["0", "1"]).optional(),
	GS_SLUG: z.string().regex(/^[a-z0-9-]{3,40}$/),
	/** Optional comma separated SSH public keys for operator break-glass access. */
	GS_SSH_KEYS: z.string().optional(),
	/**
	 * v5 B2: "false" = no Floating IP (Static IP add-on off; always for
	 * trial servers): the VM's own IPv4 is used, DNS records follow it and
	 * GS_WAKER_SERVER_ID is ignored. "true" / absent = Floating IP (pre-v5).
	 * Per server; wins over the platform-wide passthrough value.
	 */
	GS_STABLE_IP: z.enum(["true", "false"]).optional(),
	/** v3 H2 phase 2: "1" enables Docker userns-remap on the VM. Off by default. */
	GS_USERNS_REMAP: z.enum(["0", "1"]).optional(),
	/**
	 * Numeric Hetzner server id of the location's waker VM (F1). When set
	 * and GS_RUNNING=false, the stack assigns the Floating IP to the waker
	 * (`FloatingIpAssignment({ floatingIp, server: { serverId } })`) so
	 * players reach the "sleeping" responder. Omitted: the IP stays
	 * unassigned while hibernated (pre-v2 behavior).
	 */
	GS_WAKER_SERVER_ID: z
		.string()
		.regex(/^[1-9]\d{0,11}$/)
		.optional(),
});
export type GameServerStackEnv = z.infer<typeof GameServerStackEnvSchema>;
