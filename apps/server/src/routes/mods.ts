import { toObjectId } from "@alchemy/db/ids";
import { InstalledModRecord } from "@alchemy/db/models/installed-mod.model";
import {
	InstallModInputSchema,
	ModSearchQuerySchema,
	modTargetFor,
	PluginSourceSchema,
	RemoveModInputSchema,
} from "@alchemy/shared/mods";
import { Hono } from "hono";
import { z } from "zod";
import { tooManyRequests } from "../lib/errors";
import { extendRequestTimeout } from "../lib/request-timeout";
import { readJson, readQuery } from "../lib/validate";
import { serverFor } from "../services/access";
import { logActivity } from "../services/activity";
import {
	effectiveVariables,
	installMod,
	listInstalledMods,
	planModInstall,
	requireModTarget,
	unsupportedReason,
} from "../services/mods";
import { PluginSources } from "../services/plugin-sources";
import { requireUser } from "../services/session";
import { rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

const PROJECT_PARAM = /^[\w.-]{1,64}$/;
const SourceQuery = z.object({
	source: PluginSourceSchema.default("modrinth"),
});
const DISABLED_SUFFIX = /\.disabled$/;

/** F4: Modrinth search / install / remove (Minecraft Java), permission `mods`. */
export function createModRoutes(deps: AppDeps) {
	const { hub, modrinth, plugins } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/mods", async (c) => {
		const { server, serverId } = await serverFor(c, "mods");
		const target = modTargetFor(
			server.gameId,
			effectiveVariables(server),
			server.gameId === "minecraft-java" ? await modrinth.latestRelease() : null
		);
		if (!target) {
			return c.json({
				mods: [],
				reason: unsupportedReason(server),
				target: null,
			});
		}
		const mods = await listInstalledMods({ hub, modrinth, serverId }, target);
		return c.json({ mods, reason: null, target });
	});

	app.get("/:id/mods/search", async (c) => {
		const { server } = await serverFor(c, "mods");
		const target = await requireModTarget(modrinth, server);
		const query = readQuery(c, ModSearchQuerySchema);
		if (query.source !== "modrinth") {
			// v4 F6: Hangar / Spiget for plugin servers.
			PluginSources.assertPluginTarget(target, query.source);
			const result = await plugins.search(query.source, target, query);
			return c.json({ ...result, target });
		}
		const result = await modrinth.search(target, query);
		return c.json({ ...result, target });
	});

	app.get("/:id/mods/projects/:projectId/versions", async (c) => {
		const { server } = await serverFor(c, "mods");
		const target = await requireModTarget(modrinth, server);
		const projectId = c.req.param("projectId");
		const { source } = readQuery(c, SourceQuery);
		if (source !== "modrinth") {
			PluginSources.assertPluginTarget(target, source);
			return c.json({
				versions: await plugins.versions(source, projectId, target),
			});
		}
		if (!PROJECT_PARAM.test(projectId)) {
			return c.json({ versions: [] });
		}
		return c.json({ versions: await modrinth.versions(projectId, target) });
	});

	app.post("/:id/mods/install", async (c) => {
		const { user } = c.var;
		const { server, serverId } = await serverFor(c, "mods");
		const target = await requireModTarget(modrinth, server);
		const input = await readJson(c, InstallModInputSchema);
		const wait = deps.limits.files.take(user.id, 2);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const plan =
			input.source === "modrinth"
				? await planModInstall(modrinth, target, input)
				: await plugins.planInstall(input.source, target, input);
		extendRequestTimeout(c, rpcTimeoutFor("fs.pull"));
		const mod = await installMod({ hub, serverId, userId: user.id }, plan);
		await logActivity({
			message: `Installed ${plan.projectTitle} ${plan.version.versionNumber}`,
			metadata: {
				path: plan.path,
				projectId: plan.version.projectId,
				source: input.source,
				versionId: plan.version.id,
			},
			serverId,
			type: "mods.install",
			userId: user.id,
		});
		return c.json({
			dependencies: plan.version.dependencies.filter(
				(dependency) => dependency.dependencyType === "required"
			),
			mod,
			restartRequired: true,
		});
	});

	app.post("/:id/mods/remove", async (c) => {
		const { user } = c.var;
		const { server, serverId } = await serverFor(c, "mods");
		const target = await requireModTarget(modrinth, server);
		const { fileName } = await readJson(c, RemoveModInputSchema);
		const wait = deps.limits.files.take(user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const path = `${target.directory}/${fileName}`;
		await hub.call(serverId, "fs.delete", { paths: [path] });
		await InstalledModRecord.deleteMany({
			path: { $in: [path, path.replace(DISABLED_SUFFIX, "")] },
			serverId: toObjectId(serverId),
		}).exec();
		await logActivity({
			message: `Removed ${fileName}`,
			metadata: { path },
			serverId,
			type: "mods.remove",
			userId: user.id,
		});
		return c.json({ ok: true });
	});

	return app;
}
