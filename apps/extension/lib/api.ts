import type { ApiError, GameServerDto, PowerAction } from "@alchemy/shared/api";

import { getSettings } from "./settings";

export class ApiRequestError extends Error {
	readonly status: number;

	constructor(message: string, options: { cause?: unknown; status: number }) {
		super(message, { cause: options.cause });
		this.name = "ApiRequestError";
		this.status = options.status;
	}
}

export interface SessionUser {
	email: string;
	id: string;
	image?: string | null;
	name: string;
}

function isApiError(value: unknown): value is ApiError {
	return (
		typeof value === "object" &&
		value !== null &&
		"error" in value &&
		typeof (value as ApiError).error?.message === "string"
	);
}

/**
 * Authenticated request to the API server. The extension has host
 * permissions for the API origin, so the Better Auth session cookie set by
 * the web app is sent with `credentials: "include"`.
 */
export async function apiFetch<T>(
	path: string,
	init: { body?: unknown; method?: string } = {}
): Promise<T> {
	const { apiUrl } = await getSettings();
	const headers: Record<string, string> = { Accept: "application/json" };
	let body: string | undefined;
	if (init.body !== undefined) {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(init.body);
	}
	let response: Response;
	try {
		response = await fetch(`${apiUrl}${path}`, {
			body,
			credentials: "include",
			headers,
			method: init.method ?? "GET",
		});
	} catch (error) {
		throw new ApiRequestError(`Cannot reach ${apiUrl}`, {
			cause: error,
			status: 0,
		});
	}
	const text = await response.text();
	let json: unknown = null;
	if (text) {
		try {
			json = JSON.parse(text);
		} catch {
			json = null;
		}
	}
	if (!response.ok) {
		const message = isApiError(json)
			? json.error.message
			: `Request failed (${response.status})`;
		throw new ApiRequestError(message, { status: response.status });
	}
	return json as T;
}

/** Current Better Auth session user, or null when signed out. */
export async function getSessionUser(): Promise<SessionUser | null> {
	const data = await apiFetch<{ user?: SessionUser } | null>(
		"/api/auth/get-session"
	);
	return data?.user ?? null;
}

export async function listServers(): Promise<GameServerDto[]> {
	const { servers } = await apiFetch<{ servers: GameServerDto[] }>(
		"/api/servers"
	);
	return servers
		.filter((server) => server.status !== "deleted")
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function powerServer(id: string, action: PowerAction) {
	return apiFetch<{ ok: true }>(
		`/api/servers/${encodeURIComponent(id)}/power`,
		{ body: { action }, method: "POST" }
	);
}

export function wakeServer(id: string) {
	return apiFetch<GameServerDto>(
		`/api/servers/${encodeURIComponent(id)}/wake`,
		{ method: "POST" }
	);
}

export function hibernateServer(id: string) {
	return apiFetch<GameServerDto>(
		`/api/servers/${encodeURIComponent(id)}/hibernate`,
		{ method: "POST" }
	);
}

/** A server counts as "running" when its VM is up and the game process runs. */
export function isRunning(server: GameServerDto): boolean {
	return server.status === "active" && server.powerState === "running";
}
