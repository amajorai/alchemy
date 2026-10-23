import { toJobDetailDto, toJobSummaryDto } from "@alchemy/db/dto";
import { toObjectId } from "@alchemy/db/ids";
import {
	GameServer,
	type GameServerDoc,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import { InstalledModRecord } from "@alchemy/db/models/installed-mod.model";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import { Schedule } from "@alchemy/db/models/schedule.model";
import { ServerInvite } from "@alchemy/db/models/server-invite.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import {
	fillGeneratedSecrets,
	mergeVariables,
	validateVariables,
} from "@alchemy/db/variables";
import {
	ChangePlanInputSchema,
	CreateServerInputSchema,
	PowerActionSchema,
	UpdateServerInputSchema,
} from "@alchemy/shared/api";
import { type GameDefinition, getGame } from "@alchemy/shared/games";
import { hasPermission, type ServerAccess } from "@alchemy/shared/permissions";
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
	notFound,
	tooManyRequests,
} from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { extendRequestTimeout } from "../lib/request-timeout";
import { buildRuntimeConfig } from "../lib/runtime-config";
import { generateSlug } from "../lib/slug";
import { readJson, readQuery } from "../lib/validate";
import type { JobQueue } from "../provisioner/queue";
import {
	listAccessibleServers,
	missingPermissionMessage,
	serverFor,
} from "../services/access";
import { listActivity, logActivity } from "../services/activity";
import { changeServerPlan } from "../services/plan-change";
import {
	performPower,
	queueHibernate,
	queueWake,
	STUCK_STARTING,
} from "../services/power";
import { requireUser } from "../services/session";
import { rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

const log = createLogger("routes.servers");

const REDEPLOYABLE = new Set(["active", "installing", "unreachable", "error"]);
const MAX_SLUG_ATTEMPTS = 5;
/** Variable groups a member with only `mods` may edit (workshop maps, modpacks). */
const MOD_VARIABLE_GROUPS = new Set<string>(["workshop", "modpack"]);

/**
 * Whether an auto-wake flip must re-apply the hibernated stack. A hibernate
 * that is already running snapshotted the old setting, so one re-apply is
 * queued behind it (the queue runs one job per server at a time); never
 * behind a queued job (a queued wake / redeploy would be re-hibernated, a
 * queued hibernate reads the fresh setting itself).
 */
export async function needsAutoWakeReapply(
	queue: Pick<JobQueue, "hasPendingJob" | "hasQueuedJob">,
	server: Pick<GameServerDoc, "_id" | "status">
): Promise<boolean> {
	const serverId = server._id.toString();
	if (server.status === "hibernated") {
		return !(await queue.hasPendingJob(serverId));
	}
	if (server.status !== "hibernating") {
		return false;
	}
	return (
		(await queue.hasPendingJob(serverId, ["hibernate"])) &&
		!(await queue.hasQueuedJob(serverId))
	);
}

export function createServerRoutes(deps: AppDeps) {
	const { billing, bus, config, hub, queue, store } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	/** Owned servers plus servers shared with the user (F5), newest first. */
	app.get("/", async (c) => {
		const servers = await listAccessibleServers(c.var.user.id);
		return c.json({
			servers: servers.map(({ access, server }) => store.toDto(server, access)),
		});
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
			autoWake: { enabled: true },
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
			// v3 H1: RCON passwords are generated unless the user chose one.
			variables: fillGeneratedSecrets(
				game,
				mergeVariables(game.id, {}, input.variables)
			).variables,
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
		const { access, server } = await serverFor(c, null);
		return c.json(store.toDto(server, access));
	});

	app.patch("/:id", async (c) => {
		const { user } = c.var;
		const { access, server, serverId } = await serverFor(c, null);
		const input = await readJson(c, UpdateServerInputSchema);
		const game = getGame(server.gameId);
		if (!game) {
			throw badRequest("Unknown game");
		}
		assertCanUpdate(access, game, input);
		const { changes, set, variablesChanged } = planServerUpdate(
			server,
			game,
			input
		);
		if (changes.length === 0) {
			return c.json(store.toDto(server, access));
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
		const autoWakeFlipped =
			input.autoWake !== undefined &&
			input.autoWake.enabled !== (server.autoWake?.enabled ?? false);
		if (autoWakeFlipped && (await needsAutoWakeReapply(queue, updated))) {
			// Re-apply the hibernated stack: moves the Floating IP to / from the waker.
			await queue.enqueue(serverId, "hibernate", {
				context: { reason: "auto_wake_changed" },
			});
		}
		return c.json(store.toDto(updated, access));
	});

	app.delete("/:id", async (c) => {
		const { user } = c.var;
		const { access, server, serverId } = await serverFor(c, "delete");
		if (server.status === "deleting") {
			return c.json(store.toDto(server, access));
		}
		await billing.cancel(server);
		await queue.cancelQueued(serverId, "Server deleted");
		await removeCollaboration(deps, serverId);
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
			return c.json(store.toDto(deleted ?? server, access));
		}
		const updated = await store.update(serverId, {
			$set: {
				desiredState: "deleted",
				status: "deleting",
				statusMessage: "Deletion queued",
			},
		});
		await queue.enqueue(serverId, "destroy", { maxAttempts: 5 });
		return c.json(store.toDto(updated ?? server, access));
	});

	app.post("/:id/power", async (c) => {
		const { user } = c.var;
		const { server } = await serverFor(c, "power");
		const { action } = await readJson(
			c,
			z.object({ action: PowerActionSchema })
		);
		const result = await performPower(deps, server, action, user.id);
		return c.json(result, result.queued ? 202 : 200);
	});

	app.post("/:id/hibernate", async (c) => {
		const { user } = c.var;
		const { access, server } = await serverFor(c, "power");
		const { server: updated } = await queueHibernate(deps, server, user.id);
		return c.json(store.toDto(updated, access));
	});

	app.post("/:id/wake", async (c) => {
		const { user } = c.var;
		const { access, server } = await serverFor(c, "power");
		if (["waking", "active", "installing"].includes(server.status)) {
			return c.json(store.toDto(server, access));
		}
		const updated = await queueWake(deps, server, user.id);
		return c.json(store.toDto(updated, access));
	});

	/** Additive: re-run the infrastructure deploy (e.g. after an infra/agent update). */
	app.post("/:id/redeploy", async (c) => {
		const { user } = c.var;
		const { access, server, serverId } = await serverFor(c, "power");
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
		return c.json(store.toDto(updated ?? server, access));
	});

	app.post("/:id/reinstall", async (c) => {
		const { user } = c.var;
		const { serverId } = await serverFor(c, "power");
		const { wipeData } = await readJson(
			c,
			z.object({ wipeData: z.boolean().default(false) })
		);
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
		const { serverId } = await serverFor(c, "console.write");
		const { command } = await readJson(
			c,
			z.object({ command: z.string().trim().min(1).max(4096) })
		);
		const wait = deps.limits.commands.take(user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		await hub.call(serverId, "console.command", { command });
		return c.json({ ok: true });
	});

	app.get("/:id/console", async (c) => {
		const { serverId } = await serverFor(c, "console.read");
		const { lines } = readQuery(
			c,
			z.object({ lines: z.coerce.number().int().min(1).max(5000).default(500) })
		);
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
		const { server, serverId } = await serverFor(c, "console.read");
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

	/** v3 H7/H8: summaries (no raw log) for every member; the tail for `settings`. */
	app.get("/:id/jobs", async (c) => {
		const { access, serverId } = await serverFor(c, null);
		const jobs = await queue.list(serverId, 20);
		const includeLogTail = hasPermission(access, "settings");
		return c.json({
			jobs: jobs.map((job) => toJobSummaryDto(job, { includeLogTail })),
		});
	});

	/** v3 H7: one job with its full (redacted) provisioning log [settings]. */
	app.get("/:id/jobs/:jobId", async (c) => {
		const { serverId } = await serverFor(c, "settings");
		const job = await queue.findForServer(serverId, c.req.param("jobId"));
		if (!job) {
			throw notFound("Job not found");
		}
		return c.json(toJobDetailDto(job));
	});

	/** Additive: activity feed (with the acting user resolved, F5). */
	app.get("/:id/activity", async (c) => {
		const { serverId } = await serverFor(c, null);
		const { limit } = readQuery(
			c,
			z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
		);
		return c.json({ activity: await listActivity(serverId, limit) });
	});

	/** F6: change the plan (billing + hibernate/wake onto the new server type). */
	app.post("/:id/plan", async (c) => {
		const { user } = c.var;
		const { access, server } = await serverFor(c, "billing");
		const { planId } = await readJson(c, ChangePlanInputSchema);
		const result = await changeServerPlan(deps, server, planId, user.id);
		return c.json({
			apply: result.apply,
			billingUpdated: result.billingUpdated,
			server: store.toDto(result.server, access),
		});
	});

	/** F7c: reopen (or refresh) the Polar checkout of an unpaid server. */
	app.post("/:id/checkout", async (c) => {
		const { user } = c.var;
		const { access, server, serverId } = await serverFor(c, "billing");
		if (!billing.enabled) {
			throw conflict("Billing is disabled", "billing_disabled");
		}
		if (server.status !== "pending_payment") {
			throw conflict(
				"Only servers waiting for their first payment have a checkout",
				"invalid_state"
			);
		}
		const wait = deps.limits.checkout.take(user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const checkout = await billing.reopenCheckout(server, {
			email: user.email,
			id: user.id,
			name: user.name,
		});
		const fresh = (await store.findById(serverId)) ?? server;
		return c.json({
			checkoutUrl: checkout.url,
			server: store.toDto(fresh, access),
		});
	});

	return app;
}

/** Remove members, invites, schedules, mod records and notification channels of a deleted server. */
async function removeCollaboration(
	deps: Pick<AppDeps, "bus">,
	serverId: string
): Promise<void> {
	const id = toObjectId(serverId);
	const members = await ServerMember.find({ serverId: id })
		.select({ userId: 1 })
		.lean()
		.exec();
	await Promise.all([
		ServerMember.deleteMany({ serverId: id }).exec(),
		ServerInvite.deleteMany({ serverId: id }).exec(),
		Schedule.deleteMany({ serverId: id }).exec(),
		InstalledModRecord.deleteMany({ serverId: id }).exec(),
		NotificationChannel.deleteMany({ serverId: id }).exec(),
		NotificationOutbox.updateMany(
			{ serverId: id, status: "pending" },
			{ $set: { lastError: "The server was deleted", status: "failed" } }
		).exec(),
	]);
	for (const member of members) {
		deps.bus.publishAccess(serverId, member.userId, null);
	}
}

type CreateInput = z.infer<typeof CreateServerInputSchema>;
type UpdateInput = z.infer<typeof UpdateServerInputSchema>;

/**
 * PATCH needs `settings`; without it a member with `mods` may still change
 * the workshop / modpack variable groups (F4), and nothing else.
 */
export function assertCanUpdate(
	access: ServerAccess,
	game: GameDefinition,
	input: UpdateInput
): void {
	if (hasPermission(access, "settings")) {
		return;
	}
	const onlyVariables =
		input.name === undefined &&
		input.autoHibernate === undefined &&
		input.autoWake === undefined;
	const groups = new Map(game.variables.map((v) => [v.key, v.group]));
	const modKeysOnly = Object.keys(input.variables ?? {}).every((key) => {
		const group = groups.get(key);
		return group !== undefined && MOD_VARIABLE_GROUPS.has(group);
	});
	if (
		onlyVariables &&
		input.variables &&
		modKeysOnly &&
		hasPermission(access, "mods")
	) {
		return;
	}
	throw forbidden(missingPermissionMessage("settings"));
}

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
	fields: Omit<
		Partial<GameServerFields>,
		"autoWake" | "billing" | "slug" | "variables"
	> & {
		autoWake: { enabled: boolean };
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
function planServerUpdate(
	server: GameServerDoc,
	game: GameDefinition,
	input: UpdateInput
) {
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
	if (
		input.autoWake &&
		input.autoWake.enabled !== (server.autoWake?.enabled ?? false)
	) {
		set["autoWake.enabled"] = input.autoWake.enabled;
		changes.push("auto-wake");
	}
	let variablesChanged = false;
	if (input.variables) {
		const issues = validateVariables(game, input.variables);
		if (issues.length > 0) {
			throw badRequest("Invalid variables", issues);
		}
		// A generated password reset to its (empty) default gets a fresh one (v3 H1).
		const { variables: merged } = fillGeneratedSecrets(
			game,
			mergeVariables(server.gameId, server.variables, input.variables)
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
			config: buildRuntimeConfig(server, {
				secret: deps.config.betterAuthSecret,
			}),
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
