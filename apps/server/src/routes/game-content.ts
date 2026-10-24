import { toObjectId } from "@alchemy/db/ids";
import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import { InstalledModRecord } from "@alchemy/db/models/installed-mod.model";
import {
	InstallModpackInputSchema,
	MODPACK_VARIABLE_KEYS,
	ModpackSearchQuerySchema,
	ModpackSourceSchema,
	modpackVariables,
} from "@alchemy/shared/modpacks";
import {
	ChangeVersionInputSchema,
	type ChangeVersionResponse,
	isDowngrade,
	isSupportedMinecraftVersion,
	LOADER_VERSION_VARIABLES,
	type MinecraftServerType,
	type ServerVersionDto,
} from "@alchemy/shared/versions";
import {
	ActivateWorldInputSchema,
	DEFAULT_WORLD_NAME,
	ImportWorldInputSchema,
	ResetWorldInputSchema,
	supportsWorlds,
	WORLD_EXPORT_DIR,
	WORLD_LEVEL_VARIABLE,
	WorldNameSchema,
	type WorldsResponse,
} from "@alchemy/shared/worlds";
import { type Context, Hono } from "hono";
import { z } from "zod";

import { applyRuntimeConfig } from "../lib/apply-config";
import { ApiHttpError, agentOutdated, conflict, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { extendRequestTimeout } from "../lib/request-timeout";
import { readJson, readQuery } from "../lib/validate";
import {
	assertPermission,
	type ServerRouteContext,
	serverFor,
} from "../services/access";
import { logActivity } from "../services/activity";
import {
	createSafetyBackup,
	setServerVariables,
	startAgain,
	stopIfRunning,
} from "../services/game-ops";
import { modpackPreflight } from "../services/modpacks";
import { effectiveVariables } from "../services/mods";
import { assertEulaAccepted } from "../services/server-rules";
import { requireUser } from "../services/session";
import { RpcError, rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

const log = createLogger("routes.game-content");

/** Longest a world / version / modpack request may run (backup + stop + RPC). */
const CHANGE_TIMEOUT_MS = 45 * 60_000;
const MAX_COMPAT_LOOKUPS = 25;
const EXACT_VERSION = /^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/;
const DATE_STAMP = /[:T]/g;

const stamp = () =>
	new Date().toISOString().slice(0, 16).replace(DATE_STAMP, "-");

function requireJava(server: GameServerDoc, code: string, what: string): void {
	if (server.gameId !== "minecraft-java") {
		throw conflict(`${what} are available for Minecraft Java servers`, code);
	}
}

/** Loader pins and modpack variables do not survive a version change. */
const CLEARED_ON_VERSION_CHANGE: Record<string, string> = Object.fromEntries(
	[...LOADER_VERSION_VARIABLES, ...MODPACK_VARIABLE_KEYS].map((key) => [
		key,
		"",
	])
);

/**
 * Validate a version change against the catalog: `version` is what is
 * written to VERSION, `target` the exact version it means (LATEST resolved;
 * null when unknown). Upstream outages skip the existence check.
 */
async function resolveTargetVersion(
	versions: AppDeps["versions"],
	input: { type: MinecraftServerType; version: string }
): Promise<{ target: string | null; version: string }> {
	const upper = input.version.toUpperCase();
	const version =
		upper === "LATEST" || upper === "SNAPSHOT" ? upper : input.version;
	if (!isSupportedMinecraftVersion(version)) {
		throw new ApiHttpError(
			400,
			"version_unsupported",
			`Minecraft ${version} is too old for this server image`
		);
	}
	const exact = EXACT_VERSION.test(version) ? version : null;
	let list: Awaited<ReturnType<AppDeps["versions"]["list"]>>;
	try {
		list = await versions.list(input.type, version === "SNAPSHOT");
	} catch (error) {
		log.warn("version list unavailable; skipping existence check", {
			error: errorMessage(error),
		});
		return { target: exact, version };
	}
	if (exact && !list.versions.some((entry) => entry.version === exact)) {
		throw new ApiHttpError(
			400,
			"version_unsupported",
			`${input.type} has no version ${exact}`
		);
	}
	return {
		target: exact ?? (version === "LATEST" ? list.latest : null),
		version,
	};
}

const agentOffline = () =>
	conflict("Start or wake the server first", "agent_offline");

/**
 * v4 game content routes: Minecraft version switcher (F7), world
 * management (F8) and one-click modpacks (F6).
 */
export function createGameContentRoutes(deps: AppDeps) {
	const { hub, modpacks, versions } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	// ---- versions (F7) ------------------------------------------------------

	app.get("/:id/version", async (c) => {
		const { server } = await serverFor(c, "settings");
		requireJava(server, "versions_unsupported", "Version changes");
		const variables = effectiveVariables(server);
		const body: ServerVersionDto = {
			configured: variables.VERSION || "LATEST",
			lastRunVersion: server.lastRunVersion ?? null,
			type: (variables.TYPE || "PAPER").toUpperCase(),
		};
		return c.json(body);
	});

	app.post("/:id/version", async (c) => {
		const { access, server, serverId } = await serverFor(c, "settings");
		assertPermission(access, "power");
		requireJava(server, "versions_unsupported", "Version changes");
		// v5 B7: a version change restarts the game.
		assertEulaAccepted(server);
		const input = await readJson(c, ChangeVersionInputSchema);
		const { target, version } = await resolveTargetVersion(versions, input);
		const from = server.lastRunVersion ?? null;
		if (target && isDowngrade(from, target) && !input.confirmDowngrade) {
			throw new ApiHttpError(
				409,
				"downgrade_requires_confirmation",
				`Moving from ${from} to ${target} is a downgrade and can corrupt the world`,
				{ from, to: target }
			);
		}
		const online = hub.isConnected(serverId);
		// The safety backup needs the agent; never drop a requested one and
		// apply the version on the next wake without it.
		if (input.backup && !online) {
			throw agentOffline();
		}
		extendRequestTimeout(c, CHANGE_TIMEOUT_MS);
		let backupId: string | null = null;
		if (input.backup) {
			const backup = await createSafetyBackup(
				deps,
				serverId,
				`Before version change ${from ?? "unknown"} -> ${target ?? version}`,
				c.var.user.id
			);
			backupId = backup.id;
		}
		const updated = await setServerVariables(deps, server, {
			...CLEARED_ON_VERSION_CHANGE,
			TYPE: input.type,
			VERSION: version,
		});
		const restarting = online
			? await applyRuntimeConfig(deps, updated, { restart: true })
			: false;
		const incompatibleMods = target
			? await incompatibleModsFor(deps, serverId, target)
			: [];
		await logActivity({
			message: `Version changed to ${input.type} ${version}${from ? ` (was ${from})` : ""}`,
			metadata: { backupId, from, to: target ?? version, type: input.type },
			serverId,
			type: "server.version_changed",
			userId: c.var.user.id,
		});
		const body: ChangeVersionResponse = {
			backupId,
			incompatibleMods,
			restarting,
		};
		return c.json(body);
	});

	// ---- worlds (F8) --------------------------------------------------------

	const worldsServer = async (
		c: Context<AppEnv>,
		permission: "files.read" | "files.write"
	) => {
		const context = await serverFor(
			c as unknown as ServerRouteContext,
			permission
		);
		if (!supportsWorlds(context.server.gameId)) {
			throw conflict(
				"World management is available for Minecraft servers",
				"worlds_unsupported"
			);
		}
		if (!hub.isConnected(context.serverId)) {
			throw agentOffline();
		}
		// Before any backup or stop: an old agent answers 409 up front.
		if (!hub.hasFeature(context.serverId, "worlds")) {
			throw agentOutdated("worlds");
		}
		return context;
	};

	const levelVariable = (server: GameServerDoc) =>
		WORLD_LEVEL_VARIABLE[server.gameId as keyof typeof WORLD_LEVEL_VARIABLE];

	/** Point the startup level variable at the active world and push the config. */
	const syncLevel = async (server: GameServerDoc, worlds: WorldsResponse) => {
		const key = levelVariable(server);
		const fallback =
			DEFAULT_WORLD_NAME[server.gameId as keyof typeof DEFAULT_WORLD_NAME];
		const active = worlds.active ?? fallback;
		const current = effectiveVariables(server)[key] || fallback;
		if (current === active) {
			return server;
		}
		const updated = await setServerVariables(deps, server, {
			[key]: active === fallback ? "" : active,
		});
		await applyRuntimeConfig(deps, updated, { restart: false });
		return updated;
	};

	/** Backup, stop, run, sync the level variable, start again (when it was running). */
	const changeWorld = async (
		c: Context<AppEnv>,
		action: "activate" | "import" | "reset",
		options: { backup: boolean; stop: boolean },
		run: (serverId: string) => Promise<WorldsResponse>
	): Promise<WorldsResponse> => {
		const { access, server, serverId } = await worldsServer(c, "files.write");
		assertPermission(access, "power");
		// v5 B7: a world change restarts the game (when it was running).
		assertEulaAccepted(server);
		extendRequestTimeout(c, CHANGE_TIMEOUT_MS);
		if (options.backup) {
			await createSafetyBackup(
				deps,
				serverId,
				`Before world ${action} ${stamp()}`,
				c.var.user.id
			);
		}
		const wasRunning = options.stop ? await stopIfRunning(deps, server) : false;
		try {
			const worlds = await run(serverId);
			await syncLevel(server, worlds);
			return worlds;
		} finally {
			if (wasRunning) {
				await startAgain(deps, serverId);
			}
		}
	};

	app.get("/:id/worlds", async (c) => {
		const { serverId } = await worldsServer(c, "files.read");
		const { sizes } = readQuery(
			c,
			z.object({ sizes: z.enum(["true", "false"]).default("false") })
		);
		return c.json(
			await hub.call(
				serverId,
				"world.list",
				{ sizes: sizes === "true" },
				{
					timeoutMs: rpcTimeoutFor("world.list"),
				}
			)
		);
	});

	app.post("/:id/worlds/activate", async (c) => {
		const input = await readJson(c, ActivateWorldInputSchema);
		const worlds = await changeWorld(
			c,
			"activate",
			{ backup: input.backup, stop: true },
			(serverId) =>
				hub.call(
					serverId,
					"world.activate",
					{ name: input.name },
					{ timeoutMs: rpcTimeoutFor("world.activate") }
				)
		);
		await worldActivity(
			c,
			`Activated world "${input.name}"`,
			"worlds.activated",
			{ name: input.name }
		);
		return c.json(worlds);
	});

	app.post("/:id/worlds/reset", async (c) => {
		const input = await readJson(c, ResetWorldInputSchema);
		const worlds = await changeWorld(
			c,
			"reset",
			{ backup: input.backup, stop: true },
			(serverId) =>
				hub.call(
					serverId,
					"world.reset",
					{
						...(input.name ? { name: input.name } : {}),
						...(input.seed === undefined ? {} : { seed: input.seed }),
					},
					{ timeoutMs: rpcTimeoutFor("world.reset") }
				)
		);
		await worldActivity(
			c,
			`Reset world${input.name ? ` "${input.name}"` : ""}`,
			"worlds.reset",
			{
				name: input.name ?? null,
				seed: input.seed ?? null,
			}
		);
		return c.json(worlds);
	});

	app.post("/:id/worlds/import", async (c) => {
		const input = await readJson(c, ImportWorldInputSchema);
		const worlds = await changeWorld(
			c,
			"import",
			// Agents import only while the game is stopped (activating or not);
			// the game starts again afterwards when it was running.
			{ backup: input.backup, stop: true },
			(serverId) =>
				hub.call(
					serverId,
					"world.import",
					{ activate: input.activate, name: input.name, path: input.path },
					{ timeoutMs: rpcTimeoutFor("world.import") }
				)
		);
		await worldActivity(
			c,
			`Imported world "${input.name}"`,
			"worlds.imported",
			{
				activate: input.activate,
				name: input.name,
			}
		);
		return c.json(worlds);
	});

	app.post("/:id/worlds/download", async (c) => {
		const { access, serverId } = await worldsServer(c, "files.read");
		assertPermission(access, "files.write");
		const { name } = await readJson(c, z.object({ name: WorldNameSchema }));
		const { worlds } = await hub.call(serverId, "world.list", { sizes: false });
		const world = worlds.find((entry) => entry.name === name);
		if (!world) {
			throw notFound("World not found");
		}
		const path = `${WORLD_EXPORT_DIR}/${name.replaceAll(" ", "_")}-${stamp()}.zip`;
		extendRequestTimeout(c, rpcTimeoutFor("fs.compress"));
		await hub
			.call(serverId, "fs.mkdir", { path: WORLD_EXPORT_DIR })
			.catch((error) => {
				if (!(error instanceof RpcError && error.code === "already_exists")) {
					throw error;
				}
			});
		await hub.call(
			serverId,
			"fs.compress",
			{ destination: path, paths: [world.path, ...world.dimensionPaths] },
			{ timeoutMs: rpcTimeoutFor("fs.compress") }
		);
		return c.json({ path });
	});

	app.delete("/:id/worlds/:name", async (c) => {
		const { serverId } = await worldsServer(c, "files.write");
		const parsed = WorldNameSchema.safeParse(
			decodeURIComponent(c.req.param("name"))
		);
		if (!parsed.success) {
			throw notFound("World not found");
		}
		const worlds = await hub.call(
			serverId,
			"world.delete",
			{ name: parsed.data },
			{
				timeoutMs: rpcTimeoutFor("world.delete"),
			}
		);
		await worldActivity(c, `Deleted world "${parsed.data}"`, "worlds.deleted", {
			name: parsed.data,
		});
		return c.json(worlds);
	});

	const worldActivity = async (
		c: Context<AppEnv>,
		message: string,
		type: string,
		metadata: Record<string, unknown>
	) => {
		await logActivity({
			message,
			metadata,
			serverId: c.req.param("id") ?? "",
			type,
			userId: c.var.user.id,
		});
	};

	// ---- modpacks (F6) ------------------------------------------------------

	app.get("/:id/modpacks/search", async (c) => {
		const { server } = await serverFor(c, "mods");
		requireJava(server, "modpacks_unsupported", "Modpacks");
		return c.json(
			await modpacks.search(readQuery(c, ModpackSearchQuerySchema))
		);
	});

	app.get("/:id/modpacks/:source/:packId/versions", async (c) => {
		const { server } = await serverFor(c, "mods");
		requireJava(server, "modpacks_unsupported", "Modpacks");
		const source = ModpackSourceSchema.safeParse(c.req.param("source"));
		if (!source.success) {
			throw notFound("Unknown modpack source");
		}
		return c.json({
			versions: await modpacks.versions(
				source.data,
				decodeURIComponent(c.req.param("packId"))
			),
		});
	});

	const preflightFor = async (
		server: GameServerDoc,
		input: z.infer<typeof InstallModpackInputSchema>
	) => {
		const version = await modpacks.resolveVersion(
			input.source,
			input.packId,
			input.versionId
		);
		const stats = deps.bus.getStats(server._id.toString());
		const freeDiskBytes =
			stats && stats.diskTotalBytes > 0
				? Math.max(0, stats.diskTotalBytes - stats.diskUsedBytes)
				: null;
		return modpackPreflight({
			force: input.force,
			freeDiskBytes,
			gameId: server.gameId,
			location: server.location,
			planId: server.planId,
			version,
		});
	};

	app.post("/:id/modpacks/preflight", async (c) => {
		const { server } = await serverFor(c, "mods");
		requireJava(server, "modpacks_unsupported", "Modpacks");
		const input = await readJson(c, InstallModpackInputSchema);
		return c.json(await preflightFor(server, input));
	});

	app.post("/:id/modpacks/install", async (c) => {
		const { access, server, serverId } = await serverFor(c, "mods");
		assertPermission(access, "power");
		requireJava(server, "modpacks_unsupported", "Modpacks");
		// v5 B7: a modpack install reinstalls the game.
		assertEulaAccepted(server);
		const input = await readJson(c, InstallModpackInputSchema);
		if (!hub.isConnected(serverId)) {
			throw agentOffline();
		}
		const preflight = await preflightFor(server, input);
		if (!preflight.ok) {
			throw new ApiHttpError(
				409,
				"preflight_failed",
				preflight.warnings[0] ??
					"The server does not meet the pack's requirements",
				preflight
			);
		}
		extendRequestTimeout(c, CHANGE_TIMEOUT_MS);
		let backupId: string | null = null;
		if (input.backup) {
			backupId = (
				await createSafetyBackup(
					deps,
					serverId,
					`Before modpack ${input.packId} ${stamp()}`,
					c.var.user.id
				)
			).id;
		}
		const variables = modpackVariables({
			packId: input.packId,
			source: input.source,
			versionId: input.versionId ?? null,
		});
		const updated = await setServerVariables(deps, server, variables);
		await applyRuntimeConfig(deps, updated, { restart: false });
		await hub.call(
			serverId,
			"game.reinstall",
			{ wipeData: input.wipeData },
			{
				timeoutMs: rpcTimeoutFor("game.reinstall"),
			}
		);
		await logActivity({
			message: `Installing ${input.source} modpack ${input.packId}${preflight.version ? ` (${preflight.version.name})` : ""}${input.wipeData ? ", data wiped" : ""}`,
			metadata: {
				backupId,
				packId: input.packId,
				source: input.source,
				versionId: input.versionId ?? null,
				wipeData: input.wipeData,
			},
			serverId,
			type: "mods.modpack_installed",
			userId: c.var.user.id,
		});
		return c.json({ backupId, preflight, variables });
	});

	return app;

	/** Installed Modrinth mods whose version does not list the target game version. */
	async function incompatibleModsFor(
		d: Pick<AppDeps, "modrinth">,
		serverId: string,
		target: string
	): Promise<ChangeVersionResponse["incompatibleMods"]> {
		const records = await InstalledModRecord.find({
			serverId: toObjectId(serverId),
			source: { $in: ["modrinth", null] },
		})
			.limit(MAX_COMPAT_LOOKUPS)
			.lean()
			.exec();
		const out: ChangeVersionResponse["incompatibleMods"] = [];
		for (const record of records) {
			try {
				const version = await d.modrinth.version(record.versionId);
				if (!version.gameVersions.includes(target)) {
					out.push({
						fileName: record.path.split("/").at(-1) ?? record.path,
						title: record.title,
					});
				}
			} catch {
				// Unknown upstream version: no warning.
			}
		}
		return out;
	}
}
