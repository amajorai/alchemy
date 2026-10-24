import type {
	ApiError,
	CheckoutResponse,
	GameServerDto,
	PowerAction,
} from "@alchemy/shared/api";
import type { Permission } from "@alchemy/shared/permissions";

import type { CatalogBody } from "./catalog";
import {
	CAPABILITIES_HEADER,
	CAPABILITIES_VALUE,
	hasStaticIp,
	wakerServes,
} from "./format";
import { type JobRow, latestJob } from "./jobs";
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
	const headers: Record<string, string> = {
		Accept: "application/json",
		[CAPABILITIES_HEADER]: CAPABILITIES_VALUE,
	};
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

/**
 * The public `GET /api/catalog`: billing mode, games (with their
 * `recommendedPlan`), plans and the locations with a live waker VM
 * (`wakerLocations`, empty when the platform has no wakers).
 */
export async function fetchCatalog(): Promise<CatalogBody> {
	const catalog = await apiFetch<CatalogBody | null>("/api/catalog");
	return { ...catalog, wakerLocations: catalog?.wakerLocations ?? [] };
}

/**
 * Newest provisioning job of a server (v3 H7/H8): a member-safe summary,
 * never the raw log. Null when the server has no jobs.
 */
export async function fetchLatestJob(id: string): Promise<JobRow | null> {
	const body = await apiFetch<unknown>(
		`/api/servers/${encodeURIComponent(id)}/jobs`
	);
	return latestJob(body);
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

/** Reopen (or refresh) the Polar checkout of a server awaiting payment (owner only). */
export function checkoutServer(id: string) {
	return apiFetch<CheckoutResponse>(
		`/api/servers/${encodeURIComponent(id)}/checkout`,
		{ method: "POST" }
	);
}

/**
 * Whether the signed-in user holds `permission` on `server` (F5). Mirrors
 * `hasPermission(serverAccess(dto), …)` from `@alchemy/shared/permissions`
 * without bundling zod into the popup; DTOs without `access` (pre-v2 APIs)
 * are the user's own. UI only: the API enforces permissions itself.
 */
export function canUse(server: GameServerDto, permission: Permission): boolean {
	const { access } = server;
	if (!access || access.role === "owner") {
		return true;
	}
	return access.permissions.includes(permission);
}

/** Server another user shared with the signed-in user. */
export function isShared(server: GameServerDto): boolean {
	return server.access?.role === "member";
}

/**
 * Hibernated server that wakes when a player tries to join (F1). Auto-wake
 * only works where the platform runs a waker VM for the server's location or
 * network zone (v5 H5), so `wakerLocations` (from `GET /api/catalog`) must
 * cover it; an unknown list (catalog not loaded or unreachable) counts as no
 * waker. It also needs the Static IP add-on (v5 B2). A free trial with no
 * hours left never wakes (v4 F10: the waker refuses it).
 */
export function wakesOnConnect(
	server: GameServerDto,
	wakerLocations: readonly string[] | undefined
): boolean {
	const trialExhausted = (server.trial?.freeHoursRemaining ?? 1) <= 0;
	return (
		server.status === "hibernated" &&
		!trialExhausted &&
		server.autoWake?.enabled === true &&
		hasStaticIp(server) &&
		wakerServes(server.location, wakerLocations)
	);
}
