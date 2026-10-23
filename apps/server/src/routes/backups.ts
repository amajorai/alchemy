import { Hono } from "hono";
import { z } from "zod";

import { extendRequestTimeout } from "../lib/request-timeout";
import { readJson } from "../lib/validate";
import { logActivity } from "../services/activity";
import { loadOwnedServer } from "../services/ownership";
import { requireUser } from "../services/session";
import { rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

export function createBackupRoutes(deps: AppDeps) {
	const { hub } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/backups", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		return c.json(await hub.call(server._id.toString(), "backup.list", {}));
	});

	app.post("/:id/backups", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const serverId = server._id.toString();
		const { name } = await readJson(
			c,
			z.object({
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.default(
						() =>
							`Backup ${new Date().toISOString().slice(0, 16).replace("T", " ")}`
					),
			})
		);
		extendRequestTimeout(c, rpcTimeoutFor("backup.create"));
		const backup = await hub.call(serverId, "backup.create", { name });
		await logActivity({
			message: `Backup "${backup.name}" started`,
			metadata: { backupId: backup.id },
			serverId,
			type: "backup.create",
			userId: c.var.user.id,
		});
		return c.json(backup, 201);
	});

	app.post("/:id/backups/:backupId/restore", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const serverId = server._id.toString();
		const backupId = c.req.param("backupId");
		extendRequestTimeout(c, rpcTimeoutFor("backup.restore"));
		await hub.call(serverId, "backup.restore", { id: backupId });
		await logActivity({
			message: "Backup restored",
			metadata: { backupId },
			serverId,
			type: "backup.restore",
			userId: c.var.user.id,
		});
		return c.json({ ok: true });
	});

	app.delete("/:id/backups/:backupId", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const serverId = server._id.toString();
		const backupId = c.req.param("backupId");
		await hub.call(serverId, "backup.delete", { id: backupId });
		await logActivity({
			message: "Backup deleted",
			metadata: { backupId },
			serverId,
			type: "backup.delete",
			userId: c.var.user.id,
		});
		return c.json({ ok: true });
	});

	return app;
}
