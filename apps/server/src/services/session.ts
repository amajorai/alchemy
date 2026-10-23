import type { MiddlewareHandler } from "hono";

import { unauthorized } from "../lib/errors";
import type { AppDeps, AppEnv, SessionUser } from "../types";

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
];

export function needsFreshSession(method: string, path: string): boolean {
	return FRESH_SESSION_ROUTES.some(
		([routeMethod, pattern]) =>
			(routeMethod === "*" || routeMethod === method) && pattern.test(path)
	);
}

/** Resolve the Better Auth session user from request headers (cookie or Authorization: Bearer). */
export async function getSessionUser(
	deps: Pick<AppDeps, "auth">,
	headers: Headers,
	options: { fresh?: boolean } = {}
): Promise<SessionUser | null> {
	try {
		const session = await deps.auth.api.getSession({
			headers,
			...(options.fresh ? { query: { disableCookieCache: true } } : {}),
		});
		return session?.user ?? null;
	} catch {
		return null;
	}
}

/** Require a signed-in user; sets `c.var.user`. */
export function requireUser(
	deps: Pick<AppDeps, "auth">
): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		// Sub-apps mounted on the same prefix each install this middleware; resolve once.
		if (c.get("user")) {
			await next();
			return;
		}
		const user = await getSessionUser(deps, c.req.raw.headers, {
			fresh: needsFreshSession(c.req.method, c.req.path),
		});
		if (!user) {
			throw unauthorized();
		}
		c.set("user", user);
		await next();
	};
}
