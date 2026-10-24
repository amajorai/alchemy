import { join } from "node:path";

import { Hono } from "hono";
import { z } from "zod";

import { notFound } from "../lib/errors";
import { readJson } from "../lib/validate";
import { serverFor } from "../services/access";
import { requireUser } from "../services/session";
import type { AppDeps, AppEnv } from "../types";

/** The local driver's per-server state directory (see LocalDriver.dirs). */
export function localStateDir(repoRoot: string, slug: string): string {
	return join(repoRoot, ".alchemy-local", slug, "state");
}

const AgentActionSchema = z.object({ action: z.enum(["disconnect"]) });

/**
 * v5 H12 e2e seam: `/api/_test/*`, mounted only with E2E_TEST_ROUTES=1
 * (refused in production by the config). Owner/member access as usual.
 *
 *   GET  /api/_test/servers/:id/agent  -> { connected, agentPidFile, gamePidFile, localPort, status }
 *   POST /api/_test/servers/:id/agent { action: "disconnect" } -> { ok }
 */
export function createE2eRoutes(deps: AppDeps) {
	const app = new Hono<AppEnv>();
	if (!deps.config.e2e.testRoutes || deps.config.nodeEnv === "production") {
		return app;
	}
	app.use("/api/_test/*", requireUser(deps));
	app.get("/api/_test/servers/:id/agent", async (c) => {
		const { server, serverId } = await serverFor(c, null);
		const local = deps.config.provisionerDriver === "local";
		const state = local
			? localStateDir(deps.config.repoRoot, server.slug)
			: null;
		return c.json({
			agentPidFile: state ? join(state, "agent.pid") : null,
			connected: deps.hub.isConnected(serverId),
			gamePidFile: state ? join(state, "game.pid") : null,
			localPort: server.localPort ?? null,
			status: server.status,
		});
	});
	app.post("/api/_test/servers/:id/agent", async (c) => {
		const { serverId } = await serverFor(c, "power");
		const { action } = await readJson(c, AgentActionSchema);
		if (action !== "disconnect") {
			throw notFound();
		}
		deps.hub.disconnect(serverId, "e2e disconnect");
		return c.json({ ok: true });
	});
	return app;
}
