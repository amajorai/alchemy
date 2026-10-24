import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import { STATIC_IP_RESTART_MESSAGE } from "@alchemy/shared/api";

import { createLogger } from "../lib/logger";
import type { AppDeps } from "../types";

const log = createLogger("network");

/** Statuses without a stack to reconcile (the next deploy reads the settings). */
const NO_STACK = new Set(["pending_payment", "deleting", "deleted"]);

/**
 * Queue a network-only redeploy (v4: DNS, firewall, extra ports, SFTP
 * port): a `redeploy` job with `scope: "network"` that keeps the VM's
 * running state. Skipped while no stack exists, and merged into an
 * already queued full job (which applies the whole stack anyway).
 * Returns whether a job is pending for the change.
 */
export async function queueNetworkRedeploy(
	deps: Pick<AppDeps, "queue">,
	server: Pick<GameServerDoc, "_id" | "status">,
	reason: string
): Promise<boolean> {
	if (NO_STACK.has(server.status)) {
		return false;
	}
	const serverId = server._id.toString();
	const job = await deps.queue.enqueue(serverId, "redeploy", {
		context: { reason },
		scope: "network",
	});
	log.info("network redeploy queued", {
		jobId: job._id.toString(),
		reason,
		serverId,
	});
	return true;
}

/** Statuses with a VM that is up or starting. */
const VM_UP = new Set([
	"provisioning",
	"installing",
	"active",
	"waking",
	"unreachable",
	"error",
]);

/** `context.reason` of the restart that applies a Static IP change. */
export const STATIC_IP_RESTART_REASON = "static_ip_changed";

export interface StaticIpApplied {
	/**
	 * `restart`: hibernate + wake queued (the server restarts); `network`:
	 * a network redeploy of the hibernated stack; `none`: no stack yet (the
	 * next deploy reads the setting).
	 */
	apply: "network" | "none" | "restart";
	server: GameServerDoc;
}

/**
 * v5 B2: apply a saved Static IP change (`staticIp` on / off) to the stack.
 * The Floating IP is part of the VM's boot config, so a running (or
 * starting) server is hibernated and woken again (queued jobs are
 * superseded; the wake reads the new setting) and its status message says
 * it restarts ({@link STATIC_IP_RESTART_MESSAGE}). A stack without a VM
 * gets a network redeploy, which creates or deletes the Floating IP.
 */
export async function applyStaticIpToStack(
	deps: Pick<AppDeps, "queue" | "store">,
	server: GameServerDoc,
	reason: string
): Promise<StaticIpApplied> {
	const serverId = server._id.toString();
	const running = VM_UP.has(server.status) && server.desiredState === "running";
	if (!running) {
		const queued = await queueNetworkRedeploy(deps, server, reason);
		return { apply: queued ? "network" : "none", server };
	}
	await deps.queue.cancelQueued(
		serverId,
		"Superseded by the Static IP restart"
	);
	const updated =
		(await deps.store.update(serverId, {
			$set: {
				desiredState: "running",
				statusMessage: STATIC_IP_RESTART_MESSAGE,
			},
		})) ?? server;
	const context = { change: reason, reason: STATIC_IP_RESTART_REASON };
	await deps.queue.enqueue(serverId, "hibernate", { context });
	await deps.queue.enqueue(serverId, "wake", { context });
	log.info("static ip restart queued", { reason, serverId });
	return { apply: "restart", server: updated };
}
