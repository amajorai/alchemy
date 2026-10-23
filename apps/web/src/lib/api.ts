import type {
	ApiError,
	ChangePlanResponse,
	CheckoutResponse,
	CreateNotificationChannelResponse,
	CreateServerInput,
	CreateServerResponse,
	GameServerDto,
	JobDetailDto,
	NotificationChannelDto,
	NotificationChannelsResponse,
	NotificationTestResponse,
	PlayerListsResponse,
	PowerAction,
	UpdateServerInput,
} from "@alchemy/shared/api";
import type { GameDefinition } from "@alchemy/shared/games";
import type {
	InstalledModsResponse,
	InstallModInput,
	InstallModResponse,
	ModSearchQuery,
	ModSearchResponse,
	ModVersionsResponse,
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
import type {
	Backup,
	FileEntry,
	PowerState,
	Stats,
} from "@alchemy/shared/protocol";
import type {
	CreateScheduleInput,
	ScheduleDto,
	SchedulesResponse,
	UpdateScheduleInput,
} from "@alchemy/shared/schedules";

import type { JobListResponse } from "@/lib/panel/jobs";

export const SERVER_URL =
	process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3000";

const HTTP_PREFIX = /^http/;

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
		headers: body ? { "Content-Type": "application/json" } : undefined,
		method,
		...init,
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
	const qs = params.toString();
	return qs ? `?${qs}` : "";
}

export const api = {
	aiUrl: (id: string) => `${SERVER_URL}/api/servers/${id}/ai`,

	backups: {
		create: (id: string, name: string) =>
			request<Backup>("POST", `/servers/${id}/backups`, { name }),
		delete: (id: string, backupId: string) =>
			request<{ ok: true }>("DELETE", `/servers/${id}/backups/${backupId}`),
		list: (id: string) =>
			request<{ backups: Backup[] }>("GET", `/servers/${id}/backups`),
		restore: (id: string, backupId: string) =>
			request<{ ok: true }>(
				"POST",
				`/servers/${id}/backups/${backupId}/restore`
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
	createServer: (input: CreateServerInput) =>
		request<CreateServerResponse>("POST", "/servers", input),
	deleteServer: (id: string) =>
		request<GameServerDto>("DELETE", `/servers/${id}`),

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

	/** Mods & plugins, Minecraft Java (F4). */
	mods: {
		install: (id: string, input: InstallModInput) =>
			request<InstallModResponse>(
				"POST",
				`/servers/${id}/mods/install`,
				input as Json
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
		versions: (id: string, projectId: string) =>
			request<ModVersionsResponse>(
				"GET",
				`/servers/${id}/mods/projects/${enc(projectId)}/versions`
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

	/** WebSocket URL for the live panel channel. */
	socketUrl: (id: string) =>
		`${SERVER_URL.replace(HTTP_PREFIX, "ws")}/api/servers/${id}/ws`,
	stats: (id: string) =>
		request<{ state: PowerState | null; stats: Stats | null }>(
			"GET",
			`/servers/${id}/stats`
		),
	updateServer: (id: string, input: UpdateServerInput) =>
		request<GameServerDto>("PATCH", `/servers/${id}`, input as Json),
	wake: (id: string) => request<GameServerDto>("POST", `/servers/${id}/wake`),
};
