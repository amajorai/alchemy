import { ApiRequestError, SERVER_URL } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

/** Query keys for panel data, nested under the shared server key so invalidating a server clears them all. */
export const panelKeys = {
	activity: (id: string) => [...queryKeys.server(id), "activity"] as const,
	backups: (id: string) => [...queryKeys.server(id), "backups"] as const,
	fileContent: (id: string, path: string) =>
		[...queryKeys.server(id), "file-content", path] as const,
	files: (id: string, path: string) =>
		[...queryKeys.server(id), "files", path] as const,
	filesRoot: (id: string) => [...queryKeys.server(id), "files"] as const,
	/** Full redacted log of one job (v3 H7, `settings` only). */
	jobDetail: (id: string, jobId: string) =>
		[...queryKeys.server(id), "jobs", jobId] as const,
	jobs: (id: string) => [...queryKeys.server(id), "jobs"] as const,
	members: (id: string) => [...queryKeys.server(id), "members"] as const,
	modSearch: (
		id: string,
		query: { query: string; sort: string; offset: number }
	) => [...queryKeys.server(id), "mods", "search", query] as const,
	mods: (id: string) => [...queryKeys.server(id), "mods"] as const,
	modVersions: (id: string, projectId: string) =>
		[...queryKeys.server(id), "mods", "versions", projectId] as const,
	notifications: (id: string) =>
		[...queryKeys.server(id), "notifications"] as const,
	playerLists: (id: string) =>
		[...queryKeys.server(id), "player-lists"] as const,
	players: (id: string) => [...queryKeys.server(id), "players"] as const,
	schedules: (id: string) => [...queryKeys.server(id), "schedules"] as const,
};

export interface ActivityEntry {
	/** Who did it (F5); null for system/automated entries, absent on older APIs. */
	actor?: { email: string | null; id: string; name: string } | null;
	createdAt: string;
	id: string;
	message: string;
	metadata?: Record<string, unknown>;
	type: string;
	userId?: string | null;
}

/**
 * GET /api/servers/:id/activity. Returns null when the endpoint does not exist
 * (older API servers) so the tab can render an empty state instead of an error.
 */
export async function fetchActivity(
	id: string,
	limit = 200
): Promise<ActivityEntry[] | null> {
	const res = await fetch(
		`${SERVER_URL}/api/servers/${encodeURIComponent(id)}/activity?limit=${limit}`,
		{ credentials: "include" }
	);
	if (res.status === 404 || res.status === 501) {
		return null;
	}
	if (!res.ok) {
		let message = `${res.status} ${res.statusText}`;
		let code = "http_error";
		try {
			const body = (await res.json()) as {
				error?: { code?: string; message?: string };
			};
			message = body.error?.message ?? message;
			code = body.error?.code ?? code;
		} catch {
			// non-JSON body
		}
		throw new ApiRequestError(res.status, code, message);
	}
	const body = (await res.json()) as { activity?: ActivityEntry[] };
	return Array.isArray(body.activity) ? body.activity : [];
}
