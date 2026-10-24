import {
	AddCustomDomainInputSchema,
	CustomDomainHostSchema,
} from "@alchemy/shared/domains";
import { MetricsQuerySchema } from "@alchemy/shared/metrics";
import { Hono } from "hono";

import { conflict, notFound } from "../lib/errors";
import { readJson, readQuery } from "../lib/validate";
import { serverFor } from "../services/access";
import { logActivity } from "../services/activity";
import { domainsResponse, toCustomDomainDto } from "../services/domains";
import { requireUser } from "../services/session";
import type { AppDeps, AppEnv } from "../types";

const vanityDisabled = () =>
	conflict("Custom domains need a platform DNS zone", "domains_disabled");

/**
 * v4 per-server routes: SFTP connection details (F9), metrics history
 * (F11) and custom domains (F5).
 */
export function createServerNetworkRoutes(deps: AppDeps) {
	const { config, domains, metrics, sftp } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/sftp", async (c) => {
		const { access, server } = await serverFor(c, "files.read");
		return c.json(await sftp.serverInfo(server, access, c.var.user.id));
	});

	app.get("/:id/metrics", async (c) => {
		const { server } = await serverFor(c, "console.read");
		const { range, series } = readQuery(c, MetricsQuerySchema);
		return c.json(await metrics.query(server, range, series));
	});

	app.get("/:id/domains", async (c) => {
		const { server } = await serverFor(c, "settings");
		return c.json(domainsResponse(server, config.dnsZone));
	});

	app.post("/:id/domains", async (c) => {
		const { server, serverId } = await serverFor(c, "settings");
		if (!config.dnsZone) {
			throw vanityDisabled();
		}
		const { host } = await readJson(c, AddCustomDomainInputSchema);
		const updated = await domains.add(server, host);
		const domain = (updated.customDomains ?? []).find((d) => d.host === host);
		if (!domain) {
			throw notFound("Domain not found");
		}
		await logActivity({
			message: `Custom domain ${host} added`,
			metadata: { host },
			serverId,
			type: "domains.added",
			userId: c.var.user.id,
		});
		return c.json(toCustomDomainDto(updated, domain, config.dnsZone), 201);
	});

	const hostParam = (raw: string): string => {
		const parsed = CustomDomainHostSchema.safeParse(decodeURIComponent(raw));
		if (!parsed.success) {
			throw notFound("Domain not found");
		}
		return parsed.data;
	};

	app.post("/:id/domains/:host/verify", async (c) => {
		const { server } = await serverFor(c, "settings");
		const host = hostParam(c.req.param("host"));
		const updated = await domains.verify(server, host);
		const domain = (updated.customDomains ?? []).find((d) => d.host === host);
		if (!domain) {
			throw notFound("Domain not found");
		}
		return c.json(toCustomDomainDto(updated, domain, config.dnsZone));
	});

	app.delete("/:id/domains/:host", async (c) => {
		const { server, serverId } = await serverFor(c, "settings");
		const host = hostParam(c.req.param("host"));
		await domains.remove(server, host);
		await logActivity({
			message: `Custom domain ${host} removed`,
			metadata: { host },
			serverId,
			type: "domains.removed",
			userId: c.var.user.id,
		});
		return c.json({ ok: true });
	});

	return app;
}
