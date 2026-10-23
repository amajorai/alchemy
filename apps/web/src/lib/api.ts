import type {
	ApiError,
	CreateServerInput,
	CreateServerResponse,
	GameServerDto,
	PowerAction,
	ProvisionJobDto,
	UpdateServerInput,
} from "@alchemy/shared/api";
import type { GameDefinition } from "@alchemy/shared/games";
import type { LOCATION_LIST, Plan } from "@alchemy/shared/plans";
import type {
	Backup,
	FileEntry,
	PowerState,
	Stats,
} from "@alchemy/shared/protocol";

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
	jobs: (id: string) =>
		request<{ jobs: ProvisionJobDto[] }>("GET", `/servers/${id}/jobs`),

	listServers: () => request<{ servers: GameServerDto[] }>("GET", "/servers"),

	power: (id: string, action: PowerAction) =>
		request<{ ok: true }>("POST", `/servers/${id}/power`, { action }),
	/** Re-run provisioning for a server whose deploy failed or whose agent is gone. */
	redeploy: (id: string) =>
		request<GameServerDto>("POST", `/servers/${id}/redeploy`),
	reinstall: (id: string, wipeData: boolean) =>
		request<{ ok: true }>("POST", `/servers/${id}/reinstall`, { wipeData }),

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
