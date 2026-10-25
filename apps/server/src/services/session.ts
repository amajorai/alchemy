import { API_KEY_HEADER, isApiKeyToken } from "@alchemy/shared/api-keys";
import type { Context, MiddlewareHandler } from "hono";

import { runAsActor, storedUserAgent } from "../lib/actor-context";
import { clientIp } from "../lib/client-ip";
import { ApiHttpError, tooManyRequests, unauthorized } from "../lib/errors";
import { requiresSession } from "../lib/route-registry";
import type { AppDeps, AppEnv, Principal, SessionUser } from "../types";
import { assertNotDeletionPending } from "./account-state";
import type { ApiKeyService } from "./api-keys";
import { findSessionUser } from "./users";

const BEARER = /^Bearer\s+(\S+)$/i;
const API_KEY_RETRY_SECONDS = 60;

/** The API key a request presents (`Authorization: Bearer agc_…` or `x-api-key`), if any. */
export function presentedApiKey(headers: Headers): string | null {
	const bearer = BEARER.exec(headers.get("authorization") ?? "")?.[1];
	if (bearer && isApiKeyToken(bearer)) {
		return bearer;
	}
	const header = headers.get(API_KEY_HEADER)?.trim();
	return header && isApiKeyToken(header) ? header : null;
}

export const sessionRequired = () =>
	new ApiHttpError(
		403,
		"session_required",
		"API keys cannot be used here; sign in instead"
	);

/**
 * Resolve an API key request (v4 F3) to its user and scope. Throws 401 for
 * unknown, disabled or expired keys and 429 when the key's rate limit hit.
 */
export async function authenticateApiKey(
	apiKeys: Pick<ApiKeyService, "verify">,
	token: string
): Promise<{ principal: Principal; user: SessionUser }> {
	const verified = await apiKeys.verify(token);
	if (!verified.ok) {
		if (verified.reason === "rate_limited") {
			throw tooManyRequests(API_KEY_RETRY_SECONDS);
		}
		throw unauthorized("Invalid API key");
	}
	const user = await findSessionUser(verified.key.userId);
	if (!user) {
		throw unauthorized("Invalid API key");
	}
	return {
		principal: {
			keyId: verified.key.keyId,
			scope: verified.key.scope,
			userId: user.id,
		},
		user: user as SessionUser,
	};
}

/**
 * Routes that must see a revoked session immediately (v3 H14): billing,
 * deletion and membership. Everything else may use the 5-minute session
 * cookie cache.
 */
const FRESH_SESSION_ROUTES: readonly [method: string, pattern: RegExp][] = [
	["DELETE", /^\/api\/servers\/[^/]+\/?$/],
	["POST", /^\/api\/servers\/[^/]+\/(?:plan|checkout)\/?$/],
	["*", /^\/api\/servers\/[^/]+\/members(?:\/|$)/],
	["*", /^\/api\/invites(?:\/|$)/],
	// v5 H7: account deletion must not run on a revoked, cookie-cached session.
	["POST", /^\/api\/account\/deletion\/?$/],
	// v6 L8: a revoked session must not list or revoke sessions.
	["*", /^\/api\/account\/sessions(?:\/|$)/],
	// v6: minting or changing persistent credentials (API keys, SFTP, socket
	// tickets) must not run on a revoked / password-reset session that the
	// cookie cache still serves.
	["POST", /^\/api\/account\/(?:api-keys|sftp)\/?$/],
	["PATCH", /^\/api\/account\/api-keys\/[^/]+\/?$/],
	["POST", /^\/api\/ws-ticket\/?$/],
];

export function needsFreshSession(method: string, path: string): boolean {
	return FRESH_SESSION_ROUTES.some(
		([routeMethod, pattern]) =>
			(routeMethod === "*" || routeMethod === method) && pattern.test(path)
	);
}

/**
 * Resolve the Better Auth session (user and session id) from request
 * headers (cookie or Authorization: Bearer).
 */
export async function getSessionIdentity(
	deps: Pick<AppDeps, "auth">,
	headers: Headers,
	options: { fresh?: boolean } = {}
): Promise<{ sessionId: string | null; user: SessionUser } | null> {
	try {
		const session = await deps.auth.api.getSession({
			headers,
			...(options.fresh ? { query: { disableCookieCache: true } } : {}),
		});
		if (!session?.user) {
			return null;
		}
		const id = (session.session as { id?: unknown } | undefined)?.id;
		return {
			sessionId: id ? String(id) : null,
			user: session.user as SessionUser,
		};
	} catch {
		return null;
	}
}

/** Resolve the Better Auth session user from request headers (cookie or Authorization: Bearer). */
export async function getSessionUser(
	deps: Pick<AppDeps, "auth">,
	headers: Headers,
	options: { fresh?: boolean } = {}
): Promise<SessionUser | null> {
	return (await getSessionIdentity(deps, headers, options))?.user ?? null;
}

/** v6 L8: the request's client address and User-Agent for activity entries. */
export function requestOrigin(c: Context): {
	ip: string | null;
	userAgent: string | null;
} {
	return {
		ip: clientIp(c) || null,
		userAgent: storedUserAgent(c.req.header("user-agent")),
	};
}

/**
 * Require a signed-in user or an API key (v4 F3); sets `c.var.user` and
 * `c.var.principal` and runs the handler with the request's actor (for
 * activity attribution). Session-only routes refuse keys with 403
 * `session_required`.
 */
export function requireUser(
	deps: Pick<AppDeps, "apiKeys" | "auth">
): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		// Sub-apps mounted on the same prefix each install this middleware; resolve once.
		if (c.get("user")) {
			await next();
			return;
		}
		const token = presentedApiKey(c.req.raw.headers);
		if (token) {
			if (requiresSession(c.req.method, c.req.path)) {
				throw sessionRequired();
			}
			const { principal, user } = await authenticateApiKey(deps.apiKeys, token);
			await assertNotDeletionPending(c.req.method, c.req.path, user.id);
			c.set("user", user);
			c.set("principal", principal);
			await runAsActor(
				{ actorType: "api_key", keyId: principal.keyId, ...requestOrigin(c) },
				next
			);
			return;
		}
		const identity = await getSessionIdentity(deps, c.req.raw.headers, {
			fresh: needsFreshSession(c.req.method, c.req.path),
		});
		if (!identity) {
			throw unauthorized();
		}
		const { sessionId, user } = identity;
		// v5 H7: an account scheduled for deletion keeps only its deletion,
		// export and account routes.
		await assertNotDeletionPending(c.req.method, c.req.path, user.id);
		c.set("user", user);
		c.set("principal", {
			keyId: null,
			scope: null,
			sessionId,
			userId: user.id,
		});
		await runAsActor(
			{ actorType: "user", keyId: null, ...requestOrigin(c) },
			next
		);
	};
}
