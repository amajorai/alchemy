import type {
	ApiError,
	GameServerDto,
	PowerAction,
	ServerStatus,
} from "@alchemy/shared/api";
import type { PowerState, Stats } from "@alchemy/shared/protocol";
import { Platform } from "react-native";

import { authClient } from "@/lib/auth-client";

import { ENV } from "../src/env";

const TRAILING_SLASHES = /\/+$/;
const HTTP_SCHEME = /^http/;

/** Error thrown for non-2xx API responses, carrying the `ApiError` code. */
export class ApiRequestError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(
		message: string,
		options: { cause?: unknown; code: string; status: number }
	) {
		super(message, { cause: options.cause });
		this.name = "ApiRequestError";
		this.code = options.code;
		this.status = options.status;
	}
}

export function getServerUrl(): string {
	const url = ENV.EXPO_PUBLIC_SERVER_URL;
	if (!url) {
		throw new Error("EXPO_PUBLIC_SERVER_URL is not configured");
	}
	return url.replace(TRAILING_SLASHES, "");
}

/**
 * Headers that authenticate a request as the signed-in user. On native the
 * Better Auth Expo plugin keeps the session cookie in SecureStore and we send
 * it explicitly; on web the browser attaches it (`credentials: "include"`).
 */
export async function getAuthHeaders(): Promise<Record<string, string>> {
	if (Platform.OS === "web") {
		return {};
	}
	const cookie = await authClient.getCookie();
	return cookie ? { Cookie: cookie } : {};
}

function isApiError(value: unknown): value is ApiError {
	return (
		typeof value === "object" &&
		value !== null &&
		"error" in value &&
		typeof (value as ApiError).error?.message === "string"
	);
}

export async function apiFetch<T>(
	path: string,
	init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
	const headers: Record<string, string> = {
		Accept: "application/json",
		...(await getAuthHeaders()),
	};
	let body: string | undefined;
	if (init.body !== undefined) {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(init.body);
	}
	let response: Response;
	try {
		response = await fetch(`${getServerUrl()}${path}`, {
			body,
			credentials: "include",
			headers,
			method: init.method ?? "GET",
			signal: init.signal,
		});
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") {
			throw error;
		}
		throw new ApiRequestError(
			"Could not reach the server. Check your connection.",
			{ cause: error, code: "network_error", status: 0 }
		);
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
		if (isApiError(json)) {
			throw new ApiRequestError(json.error.message, {
				code: json.error.code,
				status: response.status,
			});
		}
		const unauthorized = response.status === 401;
		throw new ApiRequestError(
			unauthorized
				? "Your session has expired. Please sign in again."
				: `Request failed (${response.status})`,
			{
				code: unauthorized ? "unauthorized" : "http_error",
				status: response.status,
			}
		);
	}
	return json as T;
}

export function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return "Something went wrong";
}

export const api = {
	getServer: (id: string, signal?: AbortSignal) =>
		apiFetch<GameServerDto>(`/api/servers/${encodeURIComponent(id)}`, {
			signal,
		}),
	getStats: (id: string) =>
		apiFetch<{ state: PowerState | null; stats: Stats | null }>(
			`/api/servers/${encodeURIComponent(id)}/stats`
		),
	hibernate: (id: string) =>
		apiFetch<GameServerDto>(
			`/api/servers/${encodeURIComponent(id)}/hibernate`,
			{ method: "POST" }
		),
	listServers: (signal?: AbortSignal) =>
		apiFetch<{ servers: GameServerDto[] }>("/api/servers", { signal }),
	power: (id: string, action: PowerAction) =>
		apiFetch<{ ok: true }>(`/api/servers/${encodeURIComponent(id)}/power`, {
			body: { action },
			method: "POST",
		}),
	sendCommand: (id: string, command: string) =>
		apiFetch<{ ok: true }>(`/api/servers/${encodeURIComponent(id)}/command`, {
			body: { command },
			method: "POST",
		}),
	wake: (id: string) =>
		apiFetch<GameServerDto>(`/api/servers/${encodeURIComponent(id)}/wake`, {
			method: "POST",
		}),
};

/** `ws(s)://…/api/servers/:id/ws` for the configured API origin. */
export function serverSocketUrl(id: string): string {
	return `${getServerUrl().replace(HTTP_SCHEME, "ws")}/api/servers/${encodeURIComponent(id)}/ws`;
}

/** Statuses in which the VM is up and the agent can take power actions. */
export function canControlPower(status: ServerStatus): boolean {
	return status === "active";
}

export function canHibernate(server: GameServerDto): boolean {
	return server.status === "active" || server.status === "unreachable";
}

export function canWake(server: GameServerDto): boolean {
	return server.status === "hibernated";
}
