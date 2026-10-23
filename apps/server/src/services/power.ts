import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import type { PowerAction } from "@alchemy/shared/api";

import { conflict, paymentRequired } from "../lib/errors";
import type { AppDeps } from "../types";
import { logActivity } from "./activity";

export interface PowerResult {
	ok: true;
	/** Set when the action was turned into a provisioning job (start on a hibernated server). */
	queued?: "wake";
}

const WAKEABLE = new Set(["hibernated", "hibernating"]);

/** A server whose deletion is pending (or failed) only accepts another DELETE. */
function assertNotDeleting(server: GameServerDoc): void {
	if (server.desiredState === "deleted") {
		throw conflict(
			"This server is being deleted; retry the deletion instead",
			"invalid_state"
		);
	}
}

/** Queue a wake for a hibernated server (shared by /wake and power "start"). */
export async function queueWake(
	deps: Pick<AppDeps, "queue" | "store">,
	server: GameServerDoc,
	userId: string | null
): Promise<GameServerDoc> {
	assertNotDeleting(server);
	if (server.suspendedAt || server.status === "suspended") {
		throw paymentRequired(
			"This server is suspended until the subscription is paid"
		);
	}
	if (
		!(
			WAKEABLE.has(server.status) ||
			(server.status === "error" && server.desiredState === "hibernated")
		)
	) {
		throw conflict(
			`Cannot wake a server that is ${server.status}`,
			"invalid_state"
		);
	}
	const serverId = server._id.toString();
	await deps.queue.cancelQueued(serverId, "Superseded by wake");
	const updated = await deps.store.update(serverId, {
		$set: { desiredState: "running", statusMessage: "Wake queued" },
	});
	await deps.queue.enqueue(serverId, "wake");
	await logActivity({
		message: "Wake requested",
		serverId,
		type: "server.wake",
		userId,
	});
	return updated ?? server;
}

/** Power action via the tunnel; "start" on a hibernated server queues a wake instead. */
export async function performPower(
	deps: Pick<AppDeps, "hub" | "queue" | "store">,
	server: GameServerDoc,
	action: PowerAction,
	userId: string | null
): Promise<PowerResult> {
	assertNotDeleting(server);
	const serverId = server._id.toString();
	if (
		action === "start" &&
		(WAKEABLE.has(server.status) || server.desiredState === "hibernated")
	) {
		await queueWake(deps, server, userId);
		return { ok: true, queued: "wake" };
	}
	if (server.suspendedAt) {
		throw paymentRequired(
			"This server is suspended until the subscription is paid"
		);
	}
	await deps.hub.call(serverId, `power.${action}`, {});
	await logActivity({
		message: `Power ${action}`,
		serverId,
		type: `power.${action}`,
		userId,
	});
	return { ok: true };
}
