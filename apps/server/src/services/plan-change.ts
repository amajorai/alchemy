import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import type { ChangePlanResponse } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import {
	getPlan,
	PLANS,
	type Plan,
	validatePlanChange,
	volumeFloorGb,
} from "@alchemy/shared/plans";

import { ApiHttpError, badRequest, conflict } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { AppDeps } from "../types";
import { logActivity } from "./activity";

const log = createLogger("plan-change");

/** Statuses in which the plan can be changed (F6). */
export const PLAN_CHANGEABLE = new Set([
	"active",
	"installing",
	"hibernated",
	"unreachable",
	"error",
]);
const BLOCKING_JOBS = [
	"deploy",
	"redeploy",
	"wake",
	"hibernate",
	"destroy",
] as const;
/** Running VMs are hibernated, then woken on the new server type. */
const RUNNING = new Set(["active", "installing", "unreachable", "error"]);

export const PLAN_CHANGE_REASON = "plan_change";

export interface PlanChangeResult {
	apply: ChangePlanResponse["apply"];
	billingUpdated: boolean;
	server: GameServerDoc;
}

/**
 * Validate a plan change of `server` to `targetPlanId` (same plan, retired
 * target, unsupported game or location, shrinking Volume): 400
 * `plan_change_invalid`. Also run before a trial-upgrade checkout, so
 * nothing is charged for a change that cannot apply.
 */
export function assertPlanChangeValid(
	server: Pick<GameServerDoc, "gameId" | "hetzner" | "location" | "planId">,
	targetPlanId: string
): {
	check: Extract<ReturnType<typeof validatePlanChange>, { ok: true }>;
	current: Plan;
	target: Plan;
} {
	const current = PLANS[server.planId];
	const target = getPlan(targetPlanId);
	const game = GAMES[server.gameId];
	if (!(current && target && game)) {
		throw badRequest("Unknown plan");
	}
	const check = validatePlanChange({
		current,
		// v5 B1: a Volume of unknown size counts at its pre-v5 size.
		currentVolumeGb: volumeFloorGb({
			planId: current.id,
			storedVolumeGb: server.hetzner?.volumeGb,
			volumeExists: Boolean(server.hetzner?.volumeId),
		}),
		game,
		location: server.location,
		target,
	});
	if (!check.ok) {
		throw new ApiHttpError(400, "plan_change_invalid", check.message, {
			code: check.code,
		});
	}
	return { check, current, target };
}

/**
 * Change a server's plan (F6): validate, move the subscription, persist
 * `planId` + `pendingPlanId`, then apply. Hibernated servers apply on the
 * next wake (a hibernate job re-applies the stack first when the Volume
 * grows). Running servers hibernate and wake again: replacing a VM while
 * its Volume is attached is not safe, and the Volume can only be resized
 * while detached. `pendingPlanId` is cleared by the worker when the last
 * job of the change succeeds.
 */
export async function changeServerPlan(
	deps: Pick<AppDeps, "billing" | "hub" | "queue" | "store">,
	server: GameServerDoc,
	targetPlanId: string,
	userId: string,
	options: {
		/** The subscription is already on the target (a paid trial upgrade). */
		skipBilling?: boolean;
	} = {}
): Promise<PlanChangeResult> {
	const serverId = server._id.toString();
	if (
		server.desiredState === "deleted" ||
		!PLAN_CHANGEABLE.has(server.status)
	) {
		throw conflict(
			`The plan cannot be changed while the server is ${server.status}`,
			"invalid_state"
		);
	}
	if (await deps.queue.hasPendingJob(serverId, [...BLOCKING_JOBS])) {
		throw conflict(
			"Wait for the running infrastructure job to finish, then retry",
			"invalid_state"
		);
	}
	const { check, current, target } = assertPlanChangeValid(
		server,
		targetPlanId
	);
	const { updated: billingUpdated } = options.skipBilling
		? { updated: false }
		: await deps.billing.changePlan(server, target);
	const from = server.planId;
	const hibernated = server.status === "hibernated";
	const needsJobs = !hibernated || check.volumeGrows;
	const saved =
		(await deps.store.update(serverId, {
			$set: {
				pendingPlanId: needsJobs ? target.id : null,
				planId: target.id,
				statusMessage: needsJobs
					? `Changing plan to ${target.name}`
					: server.statusMessage,
			},
		})) ?? server;
	// v5 B1: a move off a retired plan to its successor keeps the larger
	// Volume (the deploy floors it at its current size).
	const keepsLargerVolume = check.keepsLargerVolume === true;
	await logActivity({
		message: `Plan changed from ${current.name} to ${target.name}${keepsLargerVolume ? " (keeps the larger data volume)" : ""}`,
		metadata: { billingUpdated, from, keepsLargerVolume, to: target.id },
		serverId,
		type: "server.plan_changed",
		userId,
	});
	const context = { from, reason: PLAN_CHANGE_REASON, to: target.id };
	if (hibernated) {
		if (check.volumeGrows) {
			await deps.queue.enqueue(serverId, "hibernate", {
				context: { ...context, final: true },
			});
		}
		return { apply: "immediate", billingUpdated, server: saved };
	}
	if (RUNNING.has(server.status) && deps.hub.isConnected(serverId)) {
		await deps.hub
			.call(serverId, "console.command", {
				command: `say Server is restarting to change plan (${target.name})`,
			})
			.catch((error) =>
				log.debug("plan change warning not sent", {
					error: errorMessage(error),
					serverId,
				})
			);
	}
	const running =
		(await deps.store.update(serverId, {
			$set: { desiredState: "running" },
		})) ?? saved;
	await deps.queue.enqueue(serverId, "hibernate", { context });
	await deps.queue.enqueue(serverId, "wake", {
		context: { ...context, final: true },
	});
	return { apply: "hibernate_then_redeploy", billingUpdated, server: running };
}

/** Plan-change errors that a later retry cannot fix. */
const PERMANENT_UPGRADE_ERRORS = new Set([
	"bad_request",
	"plan_change_invalid",
]);

/** v5: retries per sweep of `retryPendingTrialUpgrades`. */
const UPGRADE_RETRY_BATCH = 20;

/**
 * Apply the plan of a paid trial upgrade (or record it for a retry).
 * Returns whether nothing is left to retry.
 */
async function applyUpgradePlan(
	deps: Pick<AppDeps, "billing" | "hub" | "queue" | "store">,
	server: GameServerDoc,
	planId: string
): Promise<boolean> {
	const serverId = server._id.toString();
	try {
		if (server.planId !== planId) {
			await changeServerPlan(deps, server, planId, server.userId, {
				skipBilling: true,
			});
		}
		await deps.store.update(serverId, {
			$set: { "billing.pendingUpgradePlanId": null },
		});
		return true;
	} catch (error) {
		const code = error instanceof ApiHttpError ? error.code : null;
		const permanent = code !== null && PERMANENT_UPGRADE_ERRORS.has(code);
		log.warn("paid trial upgrade: plan change failed", {
			error: errorMessage(error),
			permanent,
			planId,
			serverId,
		});
		await deps.store.update(serverId, {
			$set: { "billing.pendingUpgradePlanId": permanent ? null : planId },
		});
		if (permanent) {
			await logActivity({
				message: `The paid upgrade could not move the server to the ${getPlan(planId)?.name ?? planId} plan: ${errorMessage(error)}. Change the plan from the server settings.`,
				metadata: { code, planId },
				serverId,
				type: "billing.upgrade_plan_failed",
			});
		}
		return permanent;
	}
}

/**
 * v4 F10 / v5: a trial-upgrade checkout was paid. The trial ends and the
 * billing mode switches in one update, before anything that can fail, so
 * a trial never ends while the server is still billed as "free". The plan
 * change is attempted next; when it cannot apply yet (the server is
 * waking, a job is pending) it is recorded as
 * `billing.pendingUpgradePlanId` and retried by the maintenance loop.
 */
export async function applyPaidTrialUpgrade(
	deps: Pick<AppDeps, "billing" | "hub" | "queue" | "store"> & {
		trial: { endTrial: TrialEnder };
	},
	serverId: string,
	planId: string,
	now = new Date()
): Promise<void> {
	const server = await deps.store.findById(serverId);
	if (!server?.trial?.active) {
		return;
	}
	const mode = deps.billing.mode === "usage" ? "usage" : "subscription";
	const ended = await deps.trial.endTrial(server, {
		"billing.meteredThrough": mode === "usage" ? now : null,
		"billing.mode": mode,
		"billing.pendingUpgradePlanId": planId,
	});
	await applyUpgradePlan(deps, ended, planId);
}

type TrialEnder = (
	server: GameServerDoc,
	extra: Record<string, unknown>
) => Promise<GameServerDoc>;

/**
 * v5: retry the plan change of paid trial upgrades that could not apply
 * when the payment arrived. Returns the number applied (or given up).
 */
export async function retryPendingTrialUpgrades(
	deps: Pick<AppDeps, "billing" | "hub" | "queue" | "store">
): Promise<number> {
	const servers = await GameServer.find({
		"billing.pendingUpgradePlanId": { $type: "string" },
		desiredState: { $ne: "deleted" },
	})
		.limit(UPGRADE_RETRY_BATCH)
		.exec();
	let done = 0;
	for (const server of servers) {
		const planId = server.billing?.pendingUpgradePlanId;
		if (planId && (await applyUpgradePlan(deps, server, planId))) {
			done += 1;
		}
	}
	return done;
}
