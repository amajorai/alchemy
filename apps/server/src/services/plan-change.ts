import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import type { ChangePlanResponse } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import {
	getPlan,
	PLANS,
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
	userId: string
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
	const { updated: billingUpdated } = await deps.billing.changePlan(
		server,
		target
	);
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
