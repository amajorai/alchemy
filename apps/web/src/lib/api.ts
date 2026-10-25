import type {
	AccountDeletionStatusDto,
	RequestAccountDeletionInput,
} from "@alchemy/shared/account-deletion";
import type {
	AccountAuditQuery,
	AccountAuditResponse,
	AccountSessionsResponse,
	RevokeOtherSessionsResponse,
} from "@alchemy/shared/account-security";
import {
	type AccountDto,
	type AccountExportDto,
	type ApiError,
	type CatalogFeatures,
	type ChangePlanResponse,
	type CheckoutResponse,
	CLIENT_CAPABILITIES_HEADER,
	CLIENT_CAPABILITIES_QUERY,
	type CreateNotificationChannelResponse,
	type CreateServerInput,
	type CreateServerResponse,
	formatClientCapabilities,
	type GameServerDto,
	type JobDetailDto,
	type NotificationChannelDto,
	type NotificationChannelsResponse,
	type NotificationTestResponse,
	type PlayerListsResponse,
	type PowerAction,
	type UpdateServerInput,
} from "@alchemy/shared/api";
import type {
	ApiKeyDto,
	ApiKeysResponse,
	CreateApiKeyInput,
	CreateApiKeyResponse,
	UpdateApiKeyInput,
} from "@alchemy/shared/api-keys";
import type {
	JoinWaitlistInput,
	JoinWaitlistResponse,
	PlanAvailabilityResponse,
} from "@alchemy/shared/availability";
import type {
	BackupRecordDto,
	BackupsResponse,
	CreateBackupInput,
	DeleteBackupScope,
} from "@alchemy/shared/backups-offsite";
import type { CrashIncidentsResponse } from "@alchemy/shared/crashes";
import type {
	CustomDomainDto,
	DomainsResponse,
	SubdomainAvailability,
} from "@alchemy/shared/domains";
import type { FsSearchResult } from "@alchemy/shared/file-search";
import type {
	FleetRedeployInput,
	FleetResponse,
	FleetRolloutDto,
} from "@alchemy/shared/fleet";
import type { GameDefinition } from "@alchemy/shared/games";
import type { AcceptTermsInput } from "@alchemy/shared/legal";
import type {
	MetricSeries,
	MetricsRange,
	MetricsResponse,
} from "@alchemy/shared/metrics";
import type {
	InstallModpackInput,
	InstallModpackResponse,
	ModpackPreflight,
	ModpackSearchResponse,
	ModpackSource,
	ModpackVersionsResponse,
} from "@alchemy/shared/modpacks";
import type {
	InstalledModsResponse,
	InstallModInput,
	InstallModResponse,
	ModSearchQuery,
	ModSearchResponse,
	ModVersionsResponse,
	PluginSource,
} from "@alchemy/shared/mods";
import type {
	NotificationChannelInput,
	UpdateNotificationChannelInput,
} from "@alchemy/shared/notifications";
import type {
	AcceptInviteResponse,
	CreateInviteInput,
	CreateInviteResponse,
	GrantablePermission,
	InvitePreview,
	MemberDto,
	MembersResponse,
} from "@alchemy/shared/permissions";
import type {
	LOCATION_LIST,
	LocationId,
	Plan,
	PlanId,
} from "@alchemy/shared/plans";
import type {
	PlayerActionInput,
	PlayerActionResponse,
	PlayersSnapshot,
} from "@alchemy/shared/players";
import type { FileEntry, PowerState, Stats } from "@alchemy/shared/protocol";
import type {
	PublicServerStatusDto,
	PublicWakeResponse,
} from "@alchemy/shared/public-status";
import type {
	CreateScheduleInput,
	ScheduleDto,
	SchedulesResponse,
	UpdateScheduleInput,
} from "@alchemy/shared/schedules";
import type {
	SftpCredentialCreatedDto,
	SftpCredentialDto,
	SftpServerInfoDto,
} from "@alchemy/shared/sftp";
import type {
	ChangeVersionInput,
	ChangeVersionResponse,
	MinecraftServerType,
	MinecraftVersionsResponse,
	ServerVersionDto,
} from "@alchemy/shared/versions";
import type {
	ActivateWorldInput,
	DownloadWorldResponse,
	ImportWorldInput,
	ResetWorldInput,
	WorldsResponse,
} from "@alchemy/shared/worlds";

import { auditQueryString } from "@/lib/account-security";
import { normalizeBackups, normalizeCreatedBackup } from "@/lib/panel/backups";
import type { JobListResponse } from "@/lib/panel/jobs";

export const SERVER_URL =
	process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3000";

const HTTP_PREFIX = /^http/;

/** v5: tells the API this client parses every v5 value (`colossus`, …). */
const CLIENT_CAPABILITIES = formatClientCapabilities();

export class ApiRequestError extends Error {
	readonly status: number;
	readonly code: string;
	readonly details: unknown;

	constructor(
		status: number,
		code: string,
		message: string,
		details?: unknown
	) {
		super(message);
		this.status = status;
		this.code = code;
		this.details = details;
	}
}

type Json = Record<string, unknown> | unknown[];

async function request<T>(
	method: string,
	path: string,
	body?: Json,
	init?: RequestInit
): Promise<T> {
	const res = await fetch(`${SERVER_URL}/api${path}`, {
		body: body ? JSON.stringify(body) : undefined,
		credentials: "include",
		method,
		...init,
		headers: {
			[CLIENT_CAPABILITIES_HEADER]: CLIENT_CAPABILITIES,
			...(body ? { "Content-Type": "application/json" } : {}),
			...(init?.headers as Record<string, string> | undefined),
		},
	});
	if (!res.ok) {
		let payload: ApiError | undefined;
		try {
			payload = (await res.json()) as ApiError;
		} catch {
			// non-JSON error body
		}
		throw new ApiRequestError(
			res.status,
			payload?.error.code ?? "http_error",
			payload?.error.message ?? `${res.status} ${res.statusText}`,
			payload?.error.details
		);
	}
	if (res.status === 204) {
		return undefined as T;
	}
	return (await res.json()) as T;
}

const enc = encodeURIComponent;

export interface CatalogResponse {
	billingMode: "subscription" | "usage" | "free";
	/**
	 * Optional platform services (v4). Absent from older APIs, which means
	 * every v4 feature is off.
	 */
	features?: CatalogFeatures;
	games: GameDefinition[];
	locations: typeof LOCATION_LIST;
	plans: Plan[];
	/**
	 * Locations with a live wake-on-connect responder (F1). Optional: older
	 * APIs omit it, which hides the auto-wake setting.
	 */
	wakerLocations?: LocationId[];
}

function modSearchParams(query: ModSearchQuery): string {
	const params = new URLSearchParams();
	if (query.query) {
		params.set("query", query.query);
	}
	if (query.offset !== undefined) {
		params.set("offset", String(query.offset));
	}
	if (query.limit !== undefined) {
		params.set("limit", String(query.limit));
	}
	if (query.sort) {
		params.set("sort", query.sort);
	}
	// Modrinth is the default; older APIs ignore unknown params.
	if (query.source && query.source !== "modrinth") {
		params.set("source", query.source);
	}
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

function queryString(
	values: Record<string, string | number | boolean | undefined>
): string {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined && value !== "") {
			params.set(key, String(value));
		}
	}
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

export const api = {
	/** v5 B7: accept the game's EULA for an existing server [power]. */
	acceptEula: (id: string) =>
		request<GameServerDto>("POST", `/servers/${id}/eula`, { accept: true }),
	/** The signed-in user's account (v4): admin flag, trial status, verified email. */
	account: {
		/** v5 B6: accept the current legal version (re-consent). */
		acceptTerms: (input: AcceptTermsInput) =>
			request<AccountDto>("POST", "/account/consent", input as Json),
		/** v6 L8: account-wide audit log (own actions, owned servers, account events). */
		audit: (query: Partial<Omit<AccountAuditQuery, "format">> = {}) =>
			request<AccountAuditResponse>(
				"GET",
				`/account/audit${auditQueryString(query)}`
			),
		/** v6 L8: CSV download of the audit log (attachment, opened as a link). */
		auditCsvUrl: (query: Partial<Omit<AccountAuditQuery, "format">> = {}) =>
			`${SERVER_URL}/api/account/audit${auditQueryString({ ...query, format: "csv" })}`,
		/** v5 H7: cancel a scheduled deletion during the grace period. */
		cancelDeletion: () =>
			request<AccountDeletionStatusDto>("DELETE", "/account/deletion"),
		deletion: () =>
			request<AccountDeletionStatusDto>("GET", "/account/deletion"),
		/** v5 H7: everything stored about the caller (JSON download). */
		export: () => request<AccountExportDto>("GET", "/account/export"),
		get: () => request<AccountDto>("GET", "/account"),
		/** v5 H7: schedule deletion (typed email confirmation). */
		requestDeletion: (input: RequestAccountDeletionInput) =>
			request<AccountDeletionStatusDto>(
				"POST",
				"/account/deletion",
				input as Json
			),
		/** v6 L8: end every session except this one. */
		revokeOtherSessions: () =>
			request<RevokeOtherSessionsResponse>(
				"POST",
				"/account/sessions/revoke-others"
			),
		/** v6 L8: end one session (404 for ids of other users). */
		revokeSession: (sessionId: string) =>
			request<{ ok: true }>("DELETE", `/account/sessions/${enc(sessionId)}`),
		/** v6 L8: the caller's signed-in sessions (session only). */
		sessions: () =>
			request<AccountSessionsResponse>("GET", "/account/sessions"),
	},

	/** Operator fleet view (F4); 404 for non-operators. */
	admin: {
		cancelRollout: (rolloutId: string) =>
			request<FleetRolloutDto>(
				"POST",
				`/admin/fleet/rollouts/${enc(rolloutId)}/cancel`
			),
		fleet: (
			filters: { egress?: string; outdated?: boolean; q?: string } = {}
		) => request<FleetResponse>("GET", `/admin/fleet${queryString(filters)}`),
		haltRollout: (rolloutId: string) =>
			request<FleetRolloutDto>(
				"POST",
				`/admin/fleet/rollouts/${enc(rolloutId)}/halt`
			),
		redeploy: (input: FleetRedeployInput) =>
			request<FleetRolloutDto>("POST", "/admin/fleet/redeploy", input as Json),
		resumeRollout: (rolloutId: string) =>
			request<FleetRolloutDto>(
				"POST",
				`/admin/fleet/rollouts/${enc(rolloutId)}/resume`
			),
	},

	aiUrl: (id: string) => `${SERVER_URL}/api/servers/${id}/ai`,

	/** Personal API keys (F3, session only). */
	apiKeys: {
		create: (input: CreateApiKeyInput) =>
			request<CreateApiKeyResponse>("POST", "/account/api-keys", input as Json),
		list: () => request<ApiKeysResponse>("GET", "/account/api-keys"),
		revoke: (keyId: string) =>
			request<{ ok: true }>("DELETE", `/account/api-keys/${enc(keyId)}`),
		update: (keyId: string, input: UpdateApiKeyInput) =>
			request<ApiKeyDto>(
				"PATCH",
				`/account/api-keys/${enc(keyId)}`,
				input as Json
			),
	},

	backups: {
		/** v4: `{ name, offsite? }`; v3 APIs ignore `offsite` and answer a `Backup`. */
		create: async (
			id: string,
			input: CreateBackupInput
		): Promise<BackupRecordDto | null> =>
			normalizeCreatedBackup(
				await request<unknown>(
					"POST",
					`/servers/${id}/backups`,
					(input.offsite === undefined ? { name: input.name } : input) as Json
				)
			),
		delete: (id: string, backupId: string, scope?: DeleteBackupScope) =>
			request<{ ok: true }>(
				"DELETE",
				`/servers/${id}/backups/${enc(backupId)}${scope ? `?scope=${scope}` : ""}`
			),
		/** 302 to a presigned GET of the offsite copy (v4). */
		downloadUrl: (id: string, backupId: string) =>
			`${SERVER_URL}/api/servers/${id}/backups/${enc(backupId)}/download`,
		/** v4 `BackupsResponse`; v3 `{ backups: Backup[] }` bodies are normalized to it. */
		list: async (id: string): Promise<BackupsResponse> =>
			normalizeBackups(await request<unknown>("GET", `/servers/${id}/backups`)),
		offsite: (id: string, backupId: string) =>
			request<BackupRecordDto>(
				"POST",
				`/servers/${id}/backups/${enc(backupId)}/offsite`
			),
		restore: (id: string, backupId: string) =>
			request<{ ok: true }>(
				"POST",
				`/servers/${id}/backups/${enc(backupId)}/restore`
			),
	},
	catalog: () => request<CatalogResponse>("GET", "/catalog"),
	/** Plan change (F6, owner only). */
	changePlan: (id: string, planId: PlanId) =>
		request<ChangePlanResponse>("POST", `/servers/${id}/plan`, { planId }),
	/** Reopen or refresh the Polar checkout of a pending_payment server (F7c). */
	checkout: (id: string) =>
		request<CheckoutResponse>("POST", `/servers/${id}/checkout`),
	command: (id: string, command: string) =>
		request<{ ok: true }>("POST", `/servers/${id}/command`, { command }),
	consoleHistory: (id: string, lines = 500) =>
		request<{ lines: string[] }>(
			"GET",
			`/servers/${id}/console?lines=${lines}`
		),
	/** v7 P1: crash incidents, newest first [console.read]. */
	crashes: (id: string) =>
		request<CrashIncidentsResponse>("GET", `/servers/${id}/crashes`),
	createServer: (input: CreateServerInput) =>
		request<CreateServerResponse>("POST", "/servers", input),
	deleteServer: (id: string) =>
		request<GameServerDto>("DELETE", `/servers/${id}`),
	/** Custom domains (F5) [settings]. */
	domains: {
		add: (id: string, host: string) =>
			request<CustomDomainDto>("POST", `/servers/${id}/domains`, { host }),
		list: (id: string) =>
			request<DomainsResponse>("GET", `/servers/${id}/domains`),
		remove: (id: string, host: string) =>
			request<{ ok: true }>("DELETE", `/servers/${id}/domains/${enc(host)}`),
		verify: (id: string, host: string) =>
			request<CustomDomainDto>(
				"POST",
				`/servers/${id}/domains/${enc(host)}/verify`
			),
	},

	files: {
		chmod: (id: string, path: string, mode: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/chmod`, {
				mode,
				path,
			}),
		compress: (id: string, paths: string[], destination: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/compress`, {
				destination,
				paths,
			}),
		copy: (id: string, from: string, to: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/copy`, { from, to }),
		delete: (id: string, paths: string[]) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/delete`, { paths }),
		downloadUrl: (id: string, path: string) =>
			`${SERVER_URL}/api/servers/${id}/files/download?path=${enc(path)}`,
		extract: (id: string, path: string, destination: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/extract`, {
				destination,
				path,
			}),
		list: (id: string, path: string) =>
			request<{ entries: FileEntry[] }>(
				"GET",
				`/servers/${id}/files?path=${enc(path)}`
			),
		mkdir: (id: string, path: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/mkdir`, { path }),
		pull: (id: string, url: string, path: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/pull`, { path, url }),
		read: (id: string, path: string) =>
			request<{ content: string; size: number }>(
				"GET",
				`/servers/${id}/files/content?path=${enc(path)}`
			),
		rename: (id: string, from: string, to: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/files/rename`, {
				from,
				to,
			}),
		/**
		 * v7 P7: name and/or content search under `root` [files.read]; 409
		 * `agent_outdated` before the agent has `fs-search`.
		 */
		search: (
			id: string,
			query: {
				caseSensitive?: boolean;
				content?: string;
				limit?: number;
				name?: string;
				root: string;
			},
			signal?: AbortSignal
		) =>
			request<FsSearchResult>(
				"GET",
				`/servers/${id}/files/search${queryString({
					caseSensitive:
						query.caseSensitive === undefined
							? undefined
							: String(query.caseSensitive),
					content: query.content,
					limit: query.limit,
					name: query.name,
					root: query.root,
				})}`,
				undefined,
				{ signal }
			),
		/** Upload with progress via XHR (fetch has no upload progress). */
		upload: (
			id: string,
			dir: string,
			files: File[],
			onProgress?: (fraction: number) => void
		) =>
			new Promise<{ ok: true; uploaded: string[] }>((resolve, reject) => {
				const form = new FormData();
				for (const file of files) {
					// webkitRelativePath preserves folder structure for directory drops
					form.append("files", file, file.webkitRelativePath || file.name);
				}
				const xhr = new XMLHttpRequest();
				xhr.open(
					"POST",
					`${SERVER_URL}/api/servers/${id}/files/upload?path=${enc(dir)}`
				);
				xhr.withCredentials = true;
				xhr.upload.onprogress = (e) => {
					if (e.lengthComputable) {
						onProgress?.(e.loaded / e.total);
					}
				};
				xhr.onload = () => {
					if (xhr.status >= 200 && xhr.status < 300) {
						resolve(JSON.parse(xhr.responseText));
					} else {
						let message = `Upload failed (${xhr.status})`;
						try {
							({
								error: { message },
							} = JSON.parse(xhr.responseText) as ApiError);
						} catch {
							// ignore
						}
						reject(new ApiRequestError(xhr.status, "upload_failed", message));
					}
				};
				xhr.onerror = () =>
					reject(
						new ApiRequestError(
							0,
							"network_error",
							"Network error during upload"
						)
					);
				xhr.send(form);
			}),
		write: (id: string, path: string, content: string) =>
			request<{ ok: true }>("PUT", `/servers/${id}/files/content`, {
				content,
				path,
			}),
	},
	getServer: (id: string) => request<GameServerDto>("GET", `/servers/${id}`),
	hibernate: (id: string) =>
		request<GameServerDto>("POST", `/servers/${id}/hibernate`),

	/** Invitation accept page (F5). */
	invites: {
		accept: (token: string) =>
			request<AcceptInviteResponse>("POST", `/invites/${enc(token)}/accept`),
		preview: (token: string) =>
			request<InvitePreview>("GET", `/invites/${enc(token)}`),
	},
	/** Full redacted log of one job (v3 H7) [settings]; 403/404 without access or on older APIs. */
	jobDetail: (id: string, jobId: string) =>
		request<JobDetailDto>("GET", `/servers/${id}/jobs/${enc(jobId)}`),
	/** Job history: v3 summaries, or full pre-v3 jobs from older APIs. */
	jobs: (id: string) => request<JobListResponse>("GET", `/servers/${id}/jobs`),

	listServers: () => request<{ servers: GameServerDto[] }>("GET", "/servers"),

	/** Sub-users (F5). */
	members: {
		invite: (id: string, input: CreateInviteInput) =>
			request<CreateInviteResponse>(
				"POST",
				`/servers/${id}/members/invites`,
				input
			),
		list: (id: string) =>
			request<MembersResponse>("GET", `/servers/${id}/members`),
		/** Remove a member; a member removing their own row leaves the server. */
		remove: (id: string, memberId: string) =>
			request<{ ok: true }>("DELETE", `/servers/${id}/members/${memberId}`),
		revokeInvite: (id: string, inviteId: string) =>
			request<{ ok: true }>(
				"DELETE",
				`/servers/${id}/members/invites/${inviteId}`
			),
		update: (
			id: string,
			memberId: string,
			permissions: GrantablePermission[]
		) =>
			request<MemberDto>("PATCH", `/servers/${id}/members/${memberId}`, {
				permissions,
			}),
	},

	/** Metrics history (F11) [console.read]. */
	metrics: (
		id: string,
		range: MetricsRange,
		series?: readonly MetricSeries[]
	) =>
		request<MetricsResponse>(
			"GET",
			`/servers/${id}/metrics${queryString({ range, series: series?.join(",") })}`
		),
	/** Minecraft software versions per server type (F7, public, cached upstream). */
	minecraftVersions: (type: MinecraftServerType, snapshots = false) =>
		request<MinecraftVersionsResponse>(
			"GET",
			`/catalog/minecraft/versions${queryString({ snapshots, type })}`
		),

	/** One-click modpacks (F6) [mods]. */
	modpacks: {
		install: (id: string, input: InstallModpackInput) =>
			request<InstallModpackResponse>(
				"POST",
				`/servers/${id}/modpacks/install`,
				input as Json
			),
		preflight: (id: string, input: InstallModpackInput) =>
			request<ModpackPreflight>(
				"POST",
				`/servers/${id}/modpacks/preflight`,
				input as Json
			),
		search: (
			id: string,
			query: {
				limit?: number;
				offset?: number;
				query?: string;
				source?: ModpackSource;
			}
		) =>
			request<ModpackSearchResponse>(
				"GET",
				`/servers/${id}/modpacks/search${queryString({
					limit: query.limit,
					offset: query.offset,
					query: query.query,
					source: query.source,
				})}`
			),
		versions: (id: string, source: ModpackSource, packId: string) =>
			request<ModpackVersionsResponse>(
				"GET",
				`/servers/${id}/modpacks/${source}/${enc(packId)}/versions`
			),
	},

	/** Mods & plugins, Minecraft Java (F4). */
	mods: {
		install: (id: string, input: InstallModInput) =>
			request<InstallModResponse>(
				"POST",
				`/servers/${id}/mods/install`,
				// Older APIs reject unknown keys; only send a non-default source.
				(input.source && input.source !== "modrinth"
					? input
					: { projectId: input.projectId, versionId: input.versionId }) as Json
			),
		list: (id: string) =>
			request<InstalledModsResponse>("GET", `/servers/${id}/mods`),
		remove: (id: string, fileName: string) =>
			request<{ ok: true }>("POST", `/servers/${id}/mods/remove`, {
				fileName,
			}),
		search: (id: string, query: ModSearchQuery) =>
			request<ModSearchResponse>(
				"GET",
				`/servers/${id}/mods/search${modSearchParams(query)}`
			),
		versions: (id: string, projectId: string, source?: PluginSource) =>
			request<ModVersionsResponse>(
				"GET",
				`/servers/${id}/mods/projects/${enc(projectId)}/versions${
					source && source !== "modrinth" ? `?source=${source}` : ""
				}`
			),
	},

	/** Event notification channels (v3 F1) [settings]; 404 on older APIs. */
	notifications: {
		create: (id: string, input: NotificationChannelInput) =>
			request<CreateNotificationChannelResponse>(
				"POST",
				`/servers/${id}/notifications`,
				input as Json
			),
		delete: (id: string, channelId: string) =>
			request<{ ok: true }>(
				"DELETE",
				`/servers/${id}/notifications/${enc(channelId)}`
			),
		list: (id: string) =>
			request<NotificationChannelsResponse>(
				"GET",
				`/servers/${id}/notifications`
			),
		test: (id: string, channelId: string) =>
			request<NotificationTestResponse>(
				"POST",
				`/servers/${id}/notifications/${enc(channelId)}/test`
			),
		update: (
			id: string,
			channelId: string,
			input: UpdateNotificationChannelInput
		) =>
			request<NotificationChannelDto>(
				"PATCH",
				`/servers/${id}/notifications/${enc(channelId)}`,
				input as Json
			),
	},
	/** v5 B3: where each plan is in stock (public; 404 on older APIs). */
	planAvailability: () =>
		request<PlanAvailabilityResponse>("GET", "/plans/availability"),

	/** Online players and player list files (F3). */
	players: {
		action: (id: string, input: PlayerActionInput) =>
			request<PlayerActionResponse>(
				"POST",
				`/servers/${id}/players/action`,
				input as Json
			),
		list: (id: string) =>
			request<PlayersSnapshot>("GET", `/servers/${id}/players`),
		lists: (id: string) =>
			request<PlayerListsResponse>("GET", `/servers/${id}/players/lists`),
	},
	power: (id: string, action: PowerAction) =>
		request<{ ok: true }>("POST", `/servers/${id}/power`, { action }),
	/** Public status page API (F12, no auth). */
	public: {
		badgeUrl: (label: string) =>
			`${SERVER_URL}/api/public/servers/${enc(label)}/badge.svg`,
		status: (label: string) =>
			request<PublicServerStatusDto>(
				"GET",
				`/public/servers/${enc(label)}`,
				undefined,
				{
					credentials: "omit",
				}
			),
		wake: (label: string, turnstileToken?: string) =>
			request<PublicWakeResponse>(
				"POST",
				`/public/servers/${enc(label)}/wake`,
				turnstileToken ? { turnstileToken } : {},
				{ credentials: "omit" }
			),
	},
	/** Re-run provisioning for a server whose deploy failed or whose agent is gone. */
	redeploy: (id: string) =>
		request<GameServerDto>("POST", `/servers/${id}/redeploy`),
	reinstall: (id: string, wipeData: boolean) =>
		request<{ ok: true }>("POST", `/servers/${id}/reinstall`, { wipeData }),

	/** Scheduled tasks (F2). */
	schedules: {
		create: (id: string, input: CreateScheduleInput) =>
			request<ScheduleDto>("POST", `/servers/${id}/schedules`, input as Json),
		delete: (id: string, scheduleId: string) =>
			request<{ ok: true }>("DELETE", `/servers/${id}/schedules/${scheduleId}`),
		list: (id: string) =>
			request<SchedulesResponse>("GET", `/servers/${id}/schedules`),
		run: (id: string, scheduleId: string) =>
			request<ScheduleDto>(
				"POST",
				`/servers/${id}/schedules/${scheduleId}/run`
			),
		update: (id: string, scheduleId: string, input: UpdateScheduleInput) =>
			request<ScheduleDto>(
				"PATCH",
				`/servers/${id}/schedules/${scheduleId}`,
				input as Json
			),
	},

	/** SFTP (F9): the caller's credential and per-server connection details. */
	sftp: {
		credential: () => request<SftpCredentialDto>("GET", "/account/sftp"),
		/** Create or rotate; the password is returned only here. */
		generate: () => request<SftpCredentialCreatedDto>("POST", "/account/sftp"),
		revoke: () => request<{ ok: true }>("DELETE", "/account/sftp"),
		server: (id: string) =>
			request<SftpServerInfoDto>("GET", `/servers/${id}/sftp`),
	},

	/** WebSocket URL for the live panel channel. */
	socketUrl: (id: string) =>
		`${SERVER_URL.replace(HTTP_PREFIX, "ws")}/api/servers/${id}/ws?${CLIENT_CAPABILITIES_QUERY}=${enc(CLIENT_CAPABILITIES)}`,
	stats: (id: string) =>
		request<{ state: PowerState | null; stats: Stats | null }>(
			"GET",
			`/servers/${id}/stats`
		),
	/** Vanity label availability (F5). */
	subdomainAvailable: (label: string) =>
		request<SubdomainAvailability>(
			"GET",
			`/subdomains/${enc(label)}/available`
		),
	/** Trial status of the signed-in user (F10). */
	trial: () => request<AccountDto["trial"]>("GET", "/account/trial"),
	updateServer: (id: string, input: UpdateServerInput) =>
		request<GameServerDto>("PATCH", `/servers/${id}`, input as Json),
	/** Minecraft version switcher (F7). */
	version: {
		change: (id: string, input: ChangeVersionInput) =>
			request<ChangeVersionResponse>(
				"POST",
				`/servers/${id}/version`,
				input as Json
			),
		get: (id: string) =>
			request<ServerVersionDto>("GET", `/servers/${id}/version`),
	},
	/** v5 B3/M5: join the waitlist of a sold-out plan or coming-soon region (public). */
	waitlist: (input: JoinWaitlistInput) =>
		request<JoinWaitlistResponse>("POST", "/waitlist", input as Json, {
			credentials: "omit",
		}),
	wake: (id: string) => request<GameServerDto>("POST", `/servers/${id}/wake`),

	/** World management (F8). */
	worlds: {
		activate: (id: string, input: ActivateWorldInput) =>
			request<WorldsResponse>(
				"POST",
				`/servers/${id}/worlds/activate`,
				input as Json
			),
		delete: (id: string, name: string) =>
			request<WorldsResponse>("DELETE", `/servers/${id}/worlds/${enc(name)}`),
		download: (id: string, name: string) =>
			request<DownloadWorldResponse>("POST", `/servers/${id}/worlds/download`, {
				name,
			}),
		import: (id: string, input: ImportWorldInput) =>
			request<WorldsResponse>(
				"POST",
				`/servers/${id}/worlds/import`,
				input as Json
			),
		list: (id: string) =>
			request<WorldsResponse>("GET", `/servers/${id}/worlds`),
		reset: (id: string, input: ResetWorldInput) =>
			request<WorldsResponse>(
				"POST",
				`/servers/${id}/worlds/reset`,
				input as Json
			),
	},
};
