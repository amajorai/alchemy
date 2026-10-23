import type { PolarClient } from "@alchemy/auth/lib/payments";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";
import type { ServerStatus } from "@alchemy/shared/api";

import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("billing.usage");

export const USAGE_TICK_MS = 5 * 60_000;
export const USAGE_EVENT_NAME = "gameserver.runtime";

/** Statuses in which a VM exists (billed at the running rate). */
const RUNNING_STATUSES: ReadonlySet<ServerStatus> = new Set([
	"provisioning",
	"installing",
	"active",
	"waking",
	"unreachable",
	"hibernating",
]);
/** Statuses in which only the Volume/IP exist. */
const HIBERNATED_STATUSES: ReadonlySet<ServerStatus> = new Set([
	"hibernated",
	"suspended",
]);

export type UsageState = "running" | "hibernated";

export function usageStateFor(status: ServerStatus): UsageState | null {
	if (RUNNING_STATUSES.has(status)) {
		return "running";
	}
	if (HIBERNATED_STATUSES.has(status)) {
		return "hibernated";
	}
	return null;
}

/** Start of the UTC hour containing `date`. */
export function hourBucket(date: Date): Date {
	const d = new Date(date);
	d.setUTCMinutes(0, 0, 0);
	return d;
}

/**
 * BILLING_MODE=usage: every 5 minutes, ingest one Polar event per billed
 * server (`gameserver.runtime`, metadata { serverId, planId, minutes, state })
 * and accumulate minutes in hourly `UsageRecord` buckets.
 */
export class UsageMeter {
	private timer: ReturnType<typeof setInterval> | null = null;
	private lastTick = Date.now();
	private readonly polar: PolarClient;
	private running = false;

	constructor(polar: PolarClient) {
		this.polar = polar;
	}

	start(): void {
		this.lastTick = Date.now();
		this.timer ??= setInterval(() => {
			this.tick().catch((error) =>
				log.error("usage tick failed", { error: errorMessage(error) })
			);
		}, USAGE_TICK_MS);
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	async tick(now = new Date()): Promise<number> {
		if (this.running) {
			return 0;
		}
		this.running = true;
		try {
			const minutes = Math.max(
				1,
				Math.round((now.getTime() - this.lastTick) / 60_000)
			);
			this.lastTick = now.getTime();
			const servers = await GameServer.find({
				"billing.mode": "usage",
				status: { $in: [...RUNNING_STATUSES, ...HIBERNATED_STATUSES] },
			})
				.select({ _id: 1, planId: 1, status: 1, userId: 1 })
				.lean()
				.exec();
			if (servers.length === 0) {
				return 0;
			}
			const periodStart = hourBucket(now);
			const events = servers.flatMap((server) => {
				const state = usageStateFor(server.status);
				if (!state) {
					return [];
				}
				return [
					{
						externalCustomerId: server.userId,
						metadata: {
							minutes,
							planId: server.planId,
							serverId: server._id.toString(),
							state,
						},
						name: USAGE_EVENT_NAME,
						timestamp: now,
					},
				];
			});
			await UsageRecord.bulkWrite(
				servers.map((server) => {
					const state = usageStateFor(server.status);
					return {
						updateOne: {
							filter: { periodStart, serverId: server._id },
							update: {
								$inc: {
									minutesHibernated: state === "hibernated" ? minutes : 0,
									minutesRunning: state === "running" ? minutes : 0,
								},
								$setOnInsert: { userId: server.userId },
							},
							upsert: true,
						},
					};
				})
			);
			try {
				for (let i = 0; i < events.length; i += 500) {
					await this.polar.events.ingest({ events: events.slice(i, i + 500) });
				}
				await UsageRecord.updateMany(
					{ periodStart, serverId: { $in: servers.map((s) => s._id) } },
					{ $set: { reportedAt: new Date() } }
				).exec();
			} catch (error) {
				log.error("polar usage ingest failed", {
					error: errorMessage(error),
					events: events.length,
				});
			}
			return events.length;
		} finally {
			this.running = false;
		}
	}
}
