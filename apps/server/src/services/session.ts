import type { MiddlewareHandler } from "hono";

import { unauthorized } from "../lib/errors";
import type { AppDeps, AppEnv, SessionUser } from "../types";

/** Resolve the Better Auth session user from request headers (cookie or Authorization: Bearer). */
export async function getSessionUser(
	deps: Pick<AppDeps, "auth">,
	headers: Headers
): Promise<SessionUser | null> {
	try {
		const session = await deps.auth.api.getSession({ headers });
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
		const user = await getSessionUser(deps, c.req.raw.headers);
		if (!user) {
			throw unauthorized();
		}
		c.set("user", user);
		await next();
	};
}
