import type { GameServerDoc } from "@alchemy/db/models/game-server.model";

import { conflict, notFound } from "../lib/errors";
import type { AppDeps } from "../types";
import { logActivity } from "./activity";

/** Statuses whose Floating IP may be routed to a waker. */
const WAKER_ROUTED = new Set(["hibernated", "hibernating", "suspended"]);

/**
 * v5 M4: quarantine a server's wake address: auto-wake goes off (and
 * stays off until lifted) and a hibernated server's stack is re-applied,
 * which moves its Floating IP off the waker, so floods aimed at it no
 * longer reach the shared waker.
 */
export async function quarantineServer(
	deps: Pick<AppDeps, "queue" | "store">,
	serverId: string,
	operator: string,
	reason: string | null
): Promise<GameServerDoc> {
	const server = await deps.store.findById(serverId);
	if (!server || server.status === "deleted") {
		throw notFound("Server not found");
	}
	if (server.quarantine) {
		return server;
	}
	const updated =
		(await deps.store.update(serverId, {
			$set: {
				"autoWake.enabled": false,
				quarantine: { at: new Date(), by: operator, reason },
			},
		})) ?? server;
	if (WAKER_ROUTED.has(server.status) && server.wakerServerId) {
		await deps.queue.enqueue(serverId, "hibernate", {
			context: { reason: "auto_wake_changed" },
		});
	}
	await logActivity({
		message: `Wake address quarantined by the platform operator${reason ? `: ${reason}` : ""}`,
		metadata: { operator, reason },
		serverId,
		type: "server.quarantined",
	});
	return updated;
}

/** v5 M4: lift a quarantine (the owner may turn auto-wake on again). */
export async function liftQuarantine(
	deps: Pick<AppDeps, "store">,
	serverId: string,
	operator: string
): Promise<GameServerDoc> {
	const server = await deps.store.findById(serverId);
	if (!server) {
		throw notFound("Server not found");
	}
	if (!server.quarantine) {
		throw conflict("The server is not quarantined", "invalid_state");
	}
	const updated =
		(await deps.store.update(serverId, { $set: { quarantine: null } })) ??
		server;
	await logActivity({
		message: "Wake address quarantine lifted",
		metadata: { operator },
		serverId,
		type: "server.quarantine_lifted",
	});
	return updated;
}
