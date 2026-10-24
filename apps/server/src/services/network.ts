import type { GameServerDoc } from "@alchemy/db/models/game-server.model";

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
