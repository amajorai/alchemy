import { timingSafeEqual } from "node:crypto";

import {
	EgressStatusSchema,
	FleetRedeployInputSchema,
} from "@alchemy/shared/fleet";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";

import { clientIp } from "../lib/client-ip";
import { notFound, tooManyRequests } from "../lib/errors";
import { readJson, readQuery } from "../lib/validate";
import { requireUser } from "../services/session";
import type { AppDeps, AppEnv } from "../types";
import { isOperator } from "./account";

const BEARER = /^Bearer\s+(.+)$/i;
const FleetQuerySchema = z.object({
	egress: EgressStatusSchema.optional(),
	outdated: z
		.enum(["true", "false"])
		.optional()
		.transform((value) => (value === undefined ? undefined : value === "true")),
	q: z.string().trim().max(100).optional(),
});

function tokenMatches(
	presented: string | undefined,
	expected: string
): boolean {
	if (!presented) {
		return false;
	}
	const a = Buffer.from(presented, "utf8");
	const b = Buffer.from(expected, "utf8");
	const same = a.length === b.length;
	return timingSafeEqual(same ? a : b, b) && same;
}

/** The fleet handlers, shared by the operator session routes and the token routes. */
function mountFleet<E extends AppEnv | { Variables: { operator: string } }>(
	app: Hono<E>,
	deps: AppDeps,
	actor: (c: Context<E>) => string
) {
	const { fleet } = deps;
	app.get("/fleet", async (c) =>
		c.json(await fleet.overview(readQuery(c, FleetQuerySchema)))
	);
	app.post("/fleet/redeploy", async (c) => {
		const input = await readJson(c, FleetRedeployInputSchema);
		return c.json(
			await fleet.redeploy(input, actor(c)),
			input.dryRun ? 200 : 201
		);
	});
	app.post("/fleet/rollouts/:rolloutId/halt", async (c) =>
		c.json(await fleet.halt(c.req.param("rolloutId")))
	);
	app.post("/fleet/rollouts/:rolloutId/resume", async (c) =>
		c.json(await fleet.resume(c.req.param("rolloutId")))
	);
	app.post("/fleet/rollouts/:rolloutId/cancel", async (c) =>
		c.json(await fleet.cancel(c.req.param("rolloutId")))
	);
}

/**
 * v4 F4 operator routes: `/api/admin/fleet*` for verified ADMIN_EMAILS
 * sessions (404 for everyone else, so the routes are not discoverable).
 */
export function createAdminRoutes(deps: AppDeps) {
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));
	app.use("*", async (c, next) => {
		if (!isOperator(deps.config, c.var.user)) {
			throw notFound();
		}
		await next();
	});
	mountFleet(app, deps, (c) => c.var.user.email || c.var.user.id);
	return app;
}

/**
 * `/internal/admin/v1/fleet*` with `Authorization: Bearer <ADMIN_TOKEN>`
 * (scripts); not mounted without ADMIN_TOKEN. Failures count toward the
 * per-IP auth failure limit.
 */
export function createInternalAdminRoutes(deps: AppDeps) {
	const app = new Hono<{ Variables: { operator: string } }>();
	const { adminToken } = deps.config;
	if (!adminToken) {
		return app;
	}
	const auth: MiddlewareHandler<{ Variables: { operator: string } }> = async (
		c,
		next
	) => {
		const ip = clientIp(c);
		const blocked = ip ? deps.limits.authFailures.peek(ip) : 0;
		if (blocked > 0) {
			throw tooManyRequests(blocked);
		}
		const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
		if (!tokenMatches(token, adminToken)) {
			if (ip) {
				deps.limits.authFailures.take(ip);
			}
			return c.json(
				{ error: { code: "unauthorized", message: "Invalid admin token" } },
				401
			);
		}
		c.set("operator", "admin-token");
		await next();
	};
	const internal = new Hono<{ Variables: { operator: string } }>();
	internal.use("*", auth);
	mountFleet(internal, deps, (c) => c.get("operator"));
	app.route("/internal/admin/v1", internal);
	return app;
}
