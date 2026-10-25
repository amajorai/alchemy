import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import type { PowerAction } from "@alchemy/shared/api";
import type { WakeSource } from "@alchemy/shared/observability";

import type { BillingService } from "../billing/service";
import { currentActor } from "../lib/actor-context";
import { conflict, paymentRequired } from "../lib/errors";
import type { TunnelHub } from "../tunnel/hub";
import type { AppDeps } from "../types";
import { logActivity } from "./activity";
import { assertEulaAccepted } from "./server-rules";
import { assertTrialCanRun } from "./trial";

export interface PowerResult {
	ok: true;
	/** Set when the action was turned into a provisioning job (start on a hibernated server). */
	queued?: "wake";
}

const WAKEABLE = new Set(["hibernated", "hibernating"]);
const HIBERNATABLE = new Set(["active", "installing", "unreachable", "error"]);
/** VM is up but the agent never said hello; recoverable once no job is pending. */
export const STUCK_STARTING = new Set(["provisioning", "waking"]);

/** A server whose deletion is pending (or failed) only accepts another DELETE. */
function assertNotDeleting(server: GameServerDoc): void {
	if (server.desiredState === "deleted") {
		throw conflict(
			"This server is being deleted; retry the deletion instead",
			"invalid_state"
		);
	}
}

/** What a wake needs: the billing gate, the job queue and the store. */
export type WakeDeps = Pick<AppDeps, "queue" | "store"> & {
	billing: Pick<BillingService, "canRun">;
};

/** v6 L13: the `source` label of a wake. */
export function wakeSourceOf(
	explicit: WakeSource | undefined,
	userId: string | null
): WakeSource {
	if (explicit) {
		return explicit;
	}
	if (!userId) {
		return "schedule";
	}
	return currentActor()?.actorType === "api_key" ? "api" : "manual";
}

/** Queue a wake for a hibernated server (shared by /wake and power "start"). */
export async function queueWake(
	deps: WakeDeps,
	server: GameServerDoc,
	userId: string | null,
	activity: {
		message?: string;
		metadata?: Record<string, unknown>;
		/**
		 * v6 L13: who asked (wake-to-ready histogram). Default: `api` for API
		 * key requests, `manual` for a user, `schedule` without one.
		 */
		source?: WakeSource;
		type?: string;
	} = {}
): Promise<GameServerDoc> {
	assertNotDeleting(server);
	if (server.suspendedAt || server.status === "suspended") {
		throw paymentRequired(
			"This server is suspended until the subscription is paid"
		);
	}
	// Same gate as wake-on-connect, for every way of waking (REST, socket,
	// AI, schedules): a lapsed period must not keep an unpaid server running.
	if (!deps.billing.canRun(server)) {
		throw paymentRequired(
			"The subscription period for this server has ended; renew it to wake the server"
		);
	}
	// v4 F10: trial servers wake only while the owner has free hours left.
	await assertTrialCanRun(server);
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
		$set: {
			desiredState: "running",
			statusMessage: "Wake queued",
			// v6 L13: observed when the agent first reports the game running.
			wakeRequest: {
				at: new Date(),
				source: wakeSourceOf(activity.source, userId),
			},
		},
	});
	await deps.queue.enqueue(serverId, "wake");
	await logActivity({
		message: activity.message ?? "Wake requested",
		metadata: activity.metadata,
		serverId,
		type: activity.type ?? "server.wake",
		userId,
	});
	return updated ?? server;
}

export interface HibernateResult {
	/** False when the server was already hibernated / hibernating (no job queued). */
	queued: boolean;
	server: GameServerDoc;
}

/**
 * Queue a hibernate (shared by /hibernate, schedules and plan changes).
 * Idempotent for servers that are already hibernated or hibernating.
 */
export async function queueHibernate(
	deps: Pick<AppDeps, "queue" | "store">,
	server: GameServerDoc,
	userId: string | null,
	options: { message?: string; reason?: string } = {}
): Promise<HibernateResult> {
	if (server.status === "hibernated" || server.status === "hibernating") {
		return { queued: false, server };
	}
	assertNotDeleting(server);
	const serverId = server._id.toString();
	const stuck =
		STUCK_STARTING.has(server.status) &&
		!(await deps.queue.hasPendingJob(serverId));
	// v5 B3: a wake waiting for capacity (no VM) can be called off.
	const waitingForCapacity =
		server.status === "waking" && Boolean(server.wakeCapacity);
	if (!(HIBERNATABLE.has(server.status) || stuck || waitingForCapacity)) {
		throw conflict(
			`Cannot hibernate a server that is ${server.status}`,
			"invalid_state"
		);
	}
	await deps.queue.cancelQueued(serverId, "Superseded by hibernate");
	const updated = await deps.store.update(serverId, {
		$set: { desiredState: "hibernated", statusMessage: "Hibernation queued" },
	});
	await deps.queue.enqueue(serverId, "hibernate");
	await logActivity({
		message: options.message ?? "Hibernation requested",
		metadata: options.reason ? { reason: options.reason } : undefined,
		serverId,
		type: "server.hibernate",
		userId,
	});
	return { queued: true, server: updated ?? server };
}

/** Power action via the tunnel; "start" on a hibernated server queues a wake instead. */
export async function performPower(
	deps: WakeDeps & { hub: Pick<TunnelHub, "call"> },
	server: GameServerDoc,
	action: PowerAction,
	userId: string | null
): Promise<PowerResult> {
	assertNotDeleting(server);
	// v5 B7: a user (re)start needs the game's EULA accepted; automatic
	// starts (schedules: no user) keep a pre-v5 server's behaviour.
	if (userId !== null && (action === "start" || action === "restart")) {
		assertEulaAccepted(server);
	}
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
