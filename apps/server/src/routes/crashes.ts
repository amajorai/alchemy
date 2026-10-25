import type { CrashIncidentsResponse } from "@alchemy/shared/crashes";
import { Hono } from "hono";

import { serverFor } from "../services/access";
import { listCrashIncidents } from "../services/crash-incidents";
import { requireUser } from "../services/session";
import type { AppDeps, AppEnv } from "../types";

/** v7 P1: crash incidents of a server (newest first). Permission `console.read`. */
export function createCrashRoutes(deps: AppDeps) {
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/crashes", async (c) => {
		const { serverId } = await serverFor(c, "console.read");
		const body: CrashIncidentsResponse = {
			incidents: await listCrashIncidents(serverId),
		};
		return c.json(body);
	});

	return app;
}
