import { GameServer } from "@alchemy/db/models/game-server.model";
import type { ServerStatus } from "@alchemy/shared/api";
import { PLAN_LIST, PLANS, type PlanId } from "@alchemy/shared/plans";

import { escapeHtml } from "../lib/email";
import { createLogger, errorMessage } from "../lib/logger";
import type { AppDeps } from "../types";
import { sweepActivityOriginsDaily } from "./account-audit";
import { purgeDueAccountDeletions } from "./account-deletion";
import { logActivity } from "./activity";
import { retryPendingTrialUpgrades } from "./plan-change";
import { findUsers } from "./users";
import { purgeNotifiedWaitlist } from "./waitlist";

const log = createLogger("maintenance");

/** v5 platform chores run this often. */
export const MAINTENANCE_INTERVAL_MS = 10 * 60_000;
/** Retired-plan notices sent per run. */
const NOTICE_BATCH = 50;
/** Statuses whose owners are told about a retired plan. */
const NOTICE_SKIP: ServerStatus[] = ["pending_payment", "deleting", "deleted"];

export const RETIRED_PLAN_IDS: readonly PlanId[] = PLAN_LIST.filter(
	(plan) => !plan.sellable
).map((plan) => plan.id);

/**
 * v5 B1: tell owners of servers on a retired plan (Inferno, Titan) once
 * that it is no longer sold and that the move to its successor is free
 * (the larger Volume is kept). Email plus an activity entry; returns the
 * number of servers notified.
 */
export async function sendRetiredPlanNotices(
	deps: Pick<AppDeps, "config" | "email">,
	now = new Date()
): Promise<number> {
	const servers = await GameServer.find({
		planId: { $in: [...RETIRED_PLAN_IDS] },
		retiredPlanNoticeAt: null,
		status: { $nin: NOTICE_SKIP },
	})
		.limit(NOTICE_BATCH)
		.exec();
	if (servers.length === 0) {
		return 0;
	}
	const owners = await findUsers(servers.map((server) => server.userId));
	let sent = 0;
	for (const server of servers) {
		const plan = PLANS[server.planId];
		const successor = plan.successorPlanId
			? PLANS[plan.successorPlanId]
			: undefined;
		const serverId = server._id.toString();
		const message = successor
			? `The ${plan.name} plan is no longer offered to new servers. Your server keeps running on it; moving it to ${successor.name} is free and keeps its data volume.`
			: `The ${plan.name} plan is no longer offered to new servers. Your server keeps running on it.`;
		const owner = owners.get(server.userId);
		if (deps.email && owner?.email) {
			const link = `${deps.config.publicWebUrl}/servers/${serverId}/settings`;
			const text = `${message}\n\nServer: ${server.name}\nChange the plan: ${link}`;
			await deps.email
				.send({
					html: `<p>${escapeHtml(message)}</p><p>Server: ${escapeHtml(server.name)}<br><a href="${escapeHtml(link)}">Change the plan</a></p>`,
					subject: `${plan.name} is retired: your server "${server.name}"`,
					text,
					to: owner.email,
				})
				.catch(() => false);
		}
		await logActivity({
			message,
			metadata: {
				planId: plan.id,
				successorPlanId: successor?.id ?? null,
			},
			serverId,
			type: "server.plan_retired",
		});
		await GameServer.updateOne(
			{ _id: server._id },
			{ $set: { retiredPlanNoticeAt: now } }
		).exec();
		sent += 1;
	}
	return sent;
}

export type MaintenanceChore = [name: string, run: () => Promise<unknown>];

/**
 * v5 periodic chores: capacity alerts (B5), account purges and teardown
 * retries (H7), paid trial upgrades whose plan change has to be retried,
 * retired-plan notices (B1), waitlist retention and (v7 L14) the bus
 * cache sweep of idle servers. Each chore fails on its own (logged).
 * `chores` replaces the list (tests).
 */
export class MaintenanceLoop {
	private timer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	private readonly chores: MaintenanceChore[];
	lastTickAt: Date | null = null;

	constructor(
		deps: Pick<
			AppDeps,
			| "billing"
			| "bus"
			| "capacity"
			| "config"
			| "email"
			| "hub"
			| "queue"
			| "store"
		>,
		chores?: MaintenanceChore[]
	) {
		this.chores = chores ?? [
			[
				"capacity alerts",
				() =>
					Object.keys(deps.config.hetznerLimits).length > 0
						? deps.capacity.checkAlerts()
						: Promise.resolve([]),
			],
			["account purge", () => purgeDueAccountDeletions(deps)],
			["paid trial upgrades", () => retryPendingTrialUpgrades(deps)],
			["retired plan notices", () => sendRetiredPlanNotices(deps)],
			["waitlist retention", () => purgeNotifiedWaitlist()],
			// v6 L8: IPs and user agents of activity older than 90 days (daily).
			["activity IP retention", () => sweepActivityOriginsDaily()],
			// v7 L14: caches of servers nobody watched for 30 minutes.
			["bus idle sweep", () => Promise.resolve(deps.bus.sweepIdle())],
		];
	}

	get intervalMs(): number {
		return MAINTENANCE_INTERVAL_MS;
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			this.tick().catch(() => undefined);
		}, MAINTENANCE_INTERVAL_MS);
		this.timer.unref?.();
		this.tick().catch(() => undefined);
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	async tick(): Promise<void> {
		if (this.running) {
			return;
		}
		this.running = true;
		try {
			for (const [name, run] of this.chores) {
				try {
					await run();
				} catch (error) {
					log.error("maintenance chore failed", {
						chore: name,
						error: errorMessage(error),
					});
				}
			}
			this.lastTickAt = new Date();
		} finally {
			this.running = false;
		}
	}
}
