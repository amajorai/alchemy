import {
	CreateBackupInputSchema,
	DeleteBackupScopeSchema,
	type OffsiteBackupSummary,
} from "@alchemy/shared/backups-offsite";
import { Hono } from "hono";
import { z } from "zod";

import { agentOutdated, conflict, notFound } from "../lib/errors";
import { extendRequestTimeout } from "../lib/request-timeout";
import { readJson, readQuery } from "../lib/validate";
import { serverFor } from "../services/access";
import { logActivity } from "../services/activity";
import { offsiteDisabled } from "../services/offsite-backups";
import { requireUser } from "../services/session";
import { rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

const BACKUP_ID = /^[\w.-]{1,128}$/;

function backupIdOf(raw: string): string {
	if (!BACKUP_ID.test(raw)) {
		throw notFound("Backup not found");
	}
	return raw;
}

function offsiteUnavailable(reason: OffsiteBackupSummary["reason"]) {
	if (reason === "agent_outdated") {
		return agentOutdated("offsite-backups");
	}
	if (reason === "plan_no_slots") {
		return conflict(
			"This plan has no offsite backup slots",
			"backup_slots_full"
		);
	}
	return offsiteDisabled();
}

const defaultName = () =>
	`Backup ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

/** Backups [backups] (v4 F2: merged local + offsite records, works while hibernated). */
export function createBackupRoutes(deps: AppDeps) {
	const { hub, offsite } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/backups", async (c) => {
		const { server } = await serverFor(c, "backups");
		return c.json(await offsite.list(server));
	});

	app.post("/:id/backups", async (c) => {
		const { server, serverId } = await serverFor(c, "backups");
		const input = await readJson(
			c,
			CreateBackupInputSchema.extend({
				name: CreateBackupInputSchema.shape.name.default(defaultName),
			})
		);
		const wantOffsite = input.offsite ?? (await offsite.defaultOffsite(server));
		if (wantOffsite && input.offsite) {
			// An explicit request must be possible (409 otherwise).
			const listing = await offsite.list(server);
			if (!listing.offsite.enabled) {
				throw offsiteUnavailable(listing.offsite.reason);
			}
		}
		extendRequestTimeout(c, rpcTimeoutFor("backup.create"));
		const backup = await hub.call(serverId, "backup.create", {
			name: input.name,
		});
		await logActivity({
			message: `Backup "${backup.name}" started`,
			metadata: { backupId: backup.id, offsite: wantOffsite },
			serverId,
			type: "backup.create",
			userId: c.var.user.id,
		});
		const record = await offsite.recordCreated(
			serverId,
			backup,
			c.var.user.id,
			wantOffsite
		);
		return c.json(record, 201);
	});

	/** v4 F2: copy an existing local backup offsite. */
	app.post("/:id/backups/:backupId/offsite", async (c) => {
		const { serverId } = await serverFor(c, "backups");
		const backupId = backupIdOf(c.req.param("backupId"));
		extendRequestTimeout(c, rpcTimeoutFor("backup.upload"));
		const record = await offsite.upload(serverId, backupId, {
			reason: "manual",
			userId: c.var.user.id,
		});
		return c.json(record);
	});

	/** v4 F2: download a remote copy (302 to a presigned GET). */
	app.get("/:id/backups/:backupId/download", async (c) => {
		const { serverId } = await serverFor(c, "backups");
		const backupId = backupIdOf(c.req.param("backupId"));
		const url = await offsite.downloadUrl(serverId, backupId);
		await logActivity({
			message: "Offsite backup downloaded",
			metadata: { backupId },
			serverId,
			type: "backup.download",
			userId: c.var.user.id,
		});
		c.header("Cache-Control", "no-store");
		return c.redirect(url, 302);
	});

	app.post("/:id/backups/:backupId/restore", async (c) => {
		const { server, serverId } = await serverFor(c, "backups");
		const backupId = backupIdOf(c.req.param("backupId"));
		extendRequestTimeout(
			c,
			rpcTimeoutFor("backup.fetch") + rpcTimeoutFor("backup.restore")
		);
		await offsite.restore(server, backupId);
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
		const { server, serverId } = await serverFor(c, "backups");
		const backupId = backupIdOf(c.req.param("backupId"));
		const { scope } = readQuery(
			c,
			z.object({ scope: DeleteBackupScopeSchema.default("all") })
		);
		await offsite.delete(server, backupId, scope);
		await logActivity({
			message:
				scope === "all" ? "Backup deleted" : `Backup deleted (${scope} copy)`,
			metadata: { backupId, scope },
			serverId,
			type: "backup.delete",
			userId: c.var.user.id,
		});
		return c.json({ ok: true });
	});

	return app;
}
