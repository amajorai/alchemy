import { toProvisionJobDto } from "@alchemy/db/dto";
import {
	GameServer,
	type GameServerDoc,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import { mergeVariables, validateVariables } from "@alchemy/db/variables";
import {
	CreateServerInputSchema,
	PowerActionSchema,
	UpdateServerInputSchema,
} from "@alchemy/shared/api";
import { getGame } from "@alchemy/shared/games";
import {
	getPlan,
	LOCATIONS,
	planAvailableIn,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { Hono } from "hono";
import { z } from "zod";

import {
	badRequest,
	conflict,
	forbidden,
	tooManyRequests,
} from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { extendRequestTimeout } from "../lib/request-timeout";
import { buildRuntimeConfig } from "../lib/runtime-config";
import { generateSlug } from "../lib/slug";
import { readJson, readQuery } from "../lib/validate";
import { listActivity, logActivity } from "../services/activity";
import { loadOwnedServer } from "../services/ownership";
import { performPower, queueWake } from "../services/power";
import { requireUser } from "../services/session";
import { rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

const log = createLogger("routes.servers");

const HIBERNATABLE = new Set(["active", "installing", "unreachable", "error"]);
const REDEPLOYABLE = new Set(["active", "installing", "unreachable", "error"]);
/** VM is up but the agent never said hello; recoverable once no job is pending. */
const STUCK_STARTING = new Set(["provisioning", "waking"]);
const MAX_SLUG_ATTEMPTS = 5;

export function createServerRoutes(deps: AppDeps) {
	const { billing, bus, config, hub, queue, store } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/", async (c) => {
		const servers = await GameServer.find({
			status: { $ne: "deleted" },
			userId: c.var.user.id,
		})
			.sort({ createdAt: -1 })
			.exec();
		return c.json({ servers: servers.map((s) => store.toDto(s)) });
	});

	app.post("/", async (c) => {
		const { user } = c.var;
		const input = await readJson(c, CreateServerInputSchema);
		const { game, plan } = resolveCreateInput(input, billing);
		const count = await GameServer.countDocuments({
			status: { $ne: "deleted" },
			userId: user.id,
		}).exec();
		if (count >= config.maxServersPerUser) {
			throw forbidden(
				`You can have at most ${config.maxServersPerUser} servers`
			);
		}
		const server = await insertWithUniqueSlug({
			billing: { mode: billing.mode === "disabled" ? "free" : billing.mode },
			desiredState: "running",
			gameId: game.id,
			location: input.location,
			name: input.name,
			planId: plan.id,
			status: billing.enabled ? "pending_payment" : "queued",
			statusMessage: billing.enabled
				? "Waiting for payment"
				: "Queued for provisioning",
			userId: user.id,
			variables: mergeVariables(game.id, {}, input.variables),
		});
		const serverId = server._id.toString();
		await logActivity({
			message: `Server "${server.name}" created (${game.shortName}, ${plan.name}, ${input.location})`,
			serverId,
			type: "server.created",
			userId: user.id,
		});
		if (!billing.enabled) {
			await queue.enqueue(serverId, "deploy");
			return c.json({ checkoutUrl: null, server: store.toDto(server) }, 201);
		}
		try {
			const checkout = await billing.createCheckout(server, {
				email: user.email,
				id: user.id,
				name: user.name,
			});
			server.billing.checkoutId = checkout.id;
			await server.save();
			return c.json(
				{ checkoutUrl: checkout.url, server: store.toDto(server) },
				201
			);
		} catch (error) {
			await GameServer.deleteOne({ _id: server._id }).exec();
			throw error;
		}
	});

	app.get("/:id", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		return c.json(store.toDto(server));
	});

	app.patch("/:id", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const input = await readJson(c, UpdateServerInputSchema);
		const serverId = server._id.toString();
		const { changes, set, variablesChanged } = planServerUpdate(server, input);
		if (changes.length === 0) {
			return c.json(store.toDto(server));
		}
		const updated = (await store.update(serverId, { $set: set })) ?? server;
		await logActivity({
			message: `Updated ${changes.join(", ")}`,
			metadata: { changed: changes },
			serverId,
			type: "server.updated",
			userId: user.id,
		});
		if (variablesChanged && hub.isConnected(serverId)) {
			await applyRuntimeConfig(deps, updated);
		}
		return c.json(store.toDto(updated));
	});

	app.delete("/:id", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const serverId = server._id.toString();
		if (server.status === "deleting") {
			return c.json(store.toDto(server));
		}
		await billing.cancel(server);
		await queue.cancelQueued(serverId, "Server deleted");
		await logActivity({
			message: "Server deletion requested",
			serverId,
			type: "server.deleted",
			userId: user.id,
		});
		const neverProvisioned =
			server.status === "pending_payment" &&
			(await queue.countJobs(serverId)) === 0;
		if (neverProvisioned) {
			const deleted = await store.update(serverId, {
				$set: {
					deletedAt: new Date(),
					desiredState: "deleted",
					status: "deleted",
					statusMessage: null,
				},
			});
			return c.json(store.toDto(deleted ?? server));
		}
		const updated = await store.update(serverId, {
			$set: {
				desiredState: "deleted",
				status: "deleting",
				statusMessage: "Deletion queued",
			},
		});
		await queue.enqueue(serverId, "destroy", { maxAttempts: 5 });
		return c.json(store.toDto(updated ?? server));
	});

	app.post("/:id/power", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const { action } = await readJson(
			c,
			z.object({ action: PowerActionSchema })
		);
		const result = await performPower(deps, server, action, user.id);
		return c.json(result, result.queued ? 202 : 200);
	});

	app.post("/:id/hibernate", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const serverId = server._id.toString();
		if (server.status === "hibernated" || server.status === "hibernating") {
			return c.json(store.toDto(server));
		}
		if (server.desiredState === "deleted") {
			throw conflict(
				"This server is being deleted; retry the deletion instead",
				"invalid_state"
			);
		}
		const stuck =
			STUCK_STARTING.has(server.status) &&
			!(await queue.hasPendingJob(serverId));
		if (!(HIBERNATABLE.has(server.status) || stuck)) {
			throw conflict(
				`Cannot hibernate a server that is ${server.status}`,
				"invalid_state"
			);
		}
		await queue.cancelQueued(serverId, "Superseded by hibernate");
		const updated = await store.update(serverId, {
			$set: { desiredState: "hibernated", statusMessage: "Hibernation queued" },
		});
		await queue.enqueue(serverId, "hibernate");
		await logActivity({
			message: "Hibernation requested",
			serverId,
			type: "server.hibernate",
			userId: user.id,
		});
		return c.json(store.toDto(updated ?? server));
	});

	app.post("/:id/wake", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		if (["waking", "active", "installing"].includes(server.status)) {
			return c.json(store.toDto(server));
		}
		const updated = await queueWake(deps, server, user.id);
		return c.json(store.toDto(updated));
	});

	/** Additive: re-run the infrastructure deploy (e.g. after an infra/agent update). */
	app.post("/:id/redeploy", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const serverId = server._id.toString();
		const stuck =
			STUCK_STARTING.has(server.status) &&
			!(await queue.hasPendingJob(serverId));
		if (
			!(REDEPLOYABLE.has(server.status) || stuck) ||
			server.desiredState !== "running"
		) {
			throw conflict(
				`Cannot redeploy a server that is ${server.status}`,
				"invalid_state"
			);
		}
		await queue.enqueue(serverId, "redeploy");
		await logActivity({
			message: "Redeploy requested",
			serverId,
			type: "server.redeploy",
			userId: user.id,
		});
		const updated = await store.update(serverId, {
			$set: { statusMessage: "Redeploy queued" },
		});
		return c.json(store.toDto(updated ?? server));
	});

	app.post("/:id/reinstall", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const { wipeData } = await readJson(
			c,
			z.object({ wipeData: z.boolean().default(false) })
		);
		const serverId = server._id.toString();
		extendRequestTimeout(c, rpcTimeoutFor("game.reinstall"));
		await hub.call(serverId, "game.reinstall", { wipeData });
		await logActivity({
			message: wipeData ? "Reinstalled game (data wiped)" : "Reinstalled game",
			metadata: { wipeData },
			serverId,
			type: "server.reinstall",
			userId: user.id,
		});
		return c.json({ ok: true });
	});

	app.post("/:id/command", async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const { command } = await readJson(
			c,
			z.object({ command: z.string().trim().min(1).max(4096) })
		);
		const wait = deps.limits.commands.take(user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		await hub.call(server._id.toString(), "console.command", { command });
		return c.json({ ok: true });
	});

	app.get("/:id/console", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const { lines } = readQuery(
			c,
			z.object({ lines: z.coerce.number().int().min(1).max(5000).default(500) })
		);
		const serverId = server._id.toString();
		const cached = bus.consoleTail(serverId, lines);
		if (cached.length >= lines || !hub.isConnected(serverId)) {
			return c.json({ lines: cached });
		}
		try {
			const history = await hub.call(serverId, "console.history", { lines });
			return c.json({ lines: history.lines });
		} catch {
			return c.json({ lines: cached });
		}
	});

	app.get("/:id/stats", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const serverId = server._id.toString();
		if (hub.isConnected(serverId)) {
			try {
				const status = await hub.call(
					serverId,
					"status.get",
					{},
					{ timeoutMs: 10_000 }
				);
				return c.json({
					state: status.state,
					stats: status.stats ?? bus.getStats(serverId),
				});
			} catch {
				// Fall back to the cache below.
			}
		}
		return c.json({
			state: server.powerState ?? "stopped",
			stats: bus.getStats(serverId),
		});
	});

	app.get("/:id/jobs", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const jobs = await queue.list(server._id.toString(), 20);
		return c.json({ jobs: jobs.map((j) => toProvisionJobDto(j)) });
	});

	/** Additive: activity feed. */
	app.get("/:id/activity", async (c) => {
		const server = await loadOwnedServer(c.req.param("id"), c.var.user.id);
		const { limit } = readQuery(
			c,
			z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
		);
		return c.json({
			activity: await listActivity(server._id.toString(), limit),
		});
	});

	return app;
}

type CreateInput = z.infer<typeof CreateServerInputSchema>;
type UpdateInput = z.infer<typeof UpdateServerInputSchema>;

/** Validate game/plan/variables of a create request. */
function resolveCreateInput(input: CreateInput, billing: AppDeps["billing"]) {
	const game = getGame(input.gameId);
	const plan = getPlan(input.planId);
	if (!(game && plan)) {
		throw badRequest("Unknown game or plan");
	}
	if (!planSupportsGame(plan, game)) {
		throw badRequest(
			`The ${plan.name} plan does not have enough resources for ${game.name}`
		);
	}
	if (!planAvailableIn(plan, input.location)) {
		throw badRequest(
			`The ${plan.name} plan is not available in ${LOCATIONS[input.location].city}`
		);
	}
	const issues = validateVariables(game, input.variables);
	if (issues.length > 0) {
		throw badRequest("Invalid variables", issues);
	}
	if (billing.enabled && !billing.productIdForPlan(plan.id)) {
		throw badRequest(
			`Plan "${plan.name}" is not available for purchase right now`
		);
	}
	return { game, plan };
}

/** Insert a server, retrying on (unlikely) slug collisions. */
async function insertWithUniqueSlug(
	fields: Omit<Partial<GameServerFields>, "billing" | "slug" | "variables"> & {
		billing: { mode: GameServerFields["billing"]["mode"] };
		gameId: GameServerFields["gameId"];
		variables: Record<string, string>;
	}
): Promise<GameServerDoc> {
	for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
		try {
			return await GameServer.create({
				...fields,
				slug: generateSlug(fields.gameId),
			});
		} catch (error) {
			if ((error as { code?: number }).code !== 11_000) {
				throw error;
			}
		}
	}
	throw conflict("Could not allocate a unique server address, please retry");
}

/** Compute the `$set` for a PATCH (validating variables). */
function planServerUpdate(server: GameServerDoc, input: UpdateInput) {
	const set: Record<string, unknown> = {};
	const changes: string[] = [];
	if (input.name !== undefined && input.name !== server.name) {
		set.name = input.name;
		changes.push("name");
	}
	if (input.autoHibernate) {
		set.autoHibernate = input.autoHibernate;
		changes.push("auto-hibernate");
	}
	let variablesChanged = false;
	if (input.variables) {
		const game = getGame(server.gameId);
		if (!game) {
			throw badRequest("Unknown game");
		}
		const issues = validateVariables(game, input.variables);
		if (issues.length > 0) {
			throw badRequest("Invalid variables", issues);
		}
		const merged = mergeVariables(
			server.gameId,
			server.variables,
			input.variables
		);
		const previous = Object.fromEntries(server.variables.entries());
		variablesChanged =
			JSON.stringify(sorted(previous)) !== JSON.stringify(sorted(merged));
		if (variablesChanged) {
			set.variables = merged;
			changes.push("startup variables");
		}
	}
	return { changes, set, variablesChanged };
}

/** Push changed variables to a connected agent (restarting a running game). */
async function applyRuntimeConfig(
	deps: AppDeps,
	server: GameServerDoc
): Promise<void> {
	const serverId = server._id.toString();
	try {
		await deps.hub.call(serverId, "config.apply", {
			config: buildRuntimeConfig(server),
			restart:
				server.powerState === "running" || server.powerState === "starting",
		});
	} catch (error) {
		log.warn("config.apply failed", { error: errorMessage(error), serverId });
		deps.bus.publish(serverId, {
			message: `Saved, but the running server could not be updated: ${errorMessage(error)}. Changes apply on next start.`,
			type: "error",
		});
	}
}

function sorted(record: Record<string, string>): [string, string][] {
	return Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
}
