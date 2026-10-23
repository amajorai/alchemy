import type { PolarClient } from "@alchemy/auth/lib/payments";
import { GameServer } from "@alchemy/db/models/game-server.model";
import {
	UsageRecord,
	type UsageRecordFields,
} from "@alchemy/db/models/usage-record.model";
import type { ServerStatus } from "@alchemy/shared/api";

import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("billing.usage");

export const USAGE_TICK_MS = 5 * 60_000;
export const USAGE_EVENT_NAME = "gameserver.runtime";
/** Unreported buckets older than this are no longer retried. */
const REPORT_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Up to two events per record, so at most 500 events per ingest call. */
const RECORDS_PER_BATCH = 250;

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
	private migrated = false;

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
			if (!this.migrated) {
				await markLegacyRecordsReported();
				this.migrated = true;
			}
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
			const periodStart = hourBucket(now);
			const billed = servers.filter((server) => usageStateFor(server.status));
			if (billed.length > 0) {
				await UsageRecord.bulkWrite(
					billed.map((server) => {
						const state = usageStateFor(server.status);
						return {
							updateOne: {
								filter: { periodStart, serverId: server._id },
								update: {
									$inc: {
										minutesHibernated: state === "hibernated" ? minutes : 0,
										minutesRunning: state === "running" ? minutes : 0,
									},
									$setOnInsert: {
										planId: server.planId,
										reportedMinutesHibernated: 0,
										reportedMinutesRunning: 0,
										userId: server.userId,
									},
								},
								upsert: true,
							},
						};
					})
				);
			}
			return await this.report(now);
		} finally {
			this.running = false;
		}
	}

	/**
	 * Ingest every bucket whose minutes are not fully reported yet (this tick's
	 * and any earlier one whose ingest failed). Event ids are deterministic per
	 * cumulative total, so re-sending after an ambiguous failure is deduplicated.
	 * Returns the number of events ingested.
	 */
	private async report(now: Date): Promise<number> {
		const records = await UsageRecord.find({
			$expr: {
				$or: [
					{ $lt: ["$reportedMinutesRunning", "$minutesRunning"] },
					{ $lt: ["$reportedMinutesHibernated", "$minutesHibernated"] },
				],
			},
			periodStart: { $gte: new Date(now.getTime() - REPORT_WINDOW_MS) },
			reportedMinutesRunning: { $exists: true },
		})
			.sort({ periodStart: 1 })
			.lean()
			.exec();
		let sent = 0;
		for (let i = 0; i < records.length; i += RECORDS_PER_BATCH) {
			const batch = records.slice(i, i + RECORDS_PER_BATCH);
			const events = batch.flatMap((record) => usageEvents(record, now));
			if (events.length === 0) {
				continue;
			}
			try {
				await this.polar.events.ingest({ events });
			} catch (error) {
				// Left unreported; retried on the next tick.
				log.error("polar usage ingest failed", {
					error: errorMessage(error),
					events: events.length,
				});
				break;
			}
			await UsageRecord.bulkWrite(
				batch.map((record) => ({
					updateOne: {
						filter: { _id: record._id },
						update: {
							$set: {
								reportedAt: new Date(),
								reportedMinutesHibernated: record.minutesHibernated,
								reportedMinutesRunning: record.minutesRunning,
							},
						},
					},
				}))
			);
			sent += events.length;
		}
		return sent;
	}
}

type UsageRecordLean = UsageRecordFields & { _id: unknown };

function usageEvents(record: UsageRecordLean, now: Date) {
	const serverId = record.serverId.toString();
	const bucket = record.periodStart.toISOString();
	const pending: [UsageState, number, number][] = [
		[
			"running",
			record.minutesRunning,
			record.minutesRunning - (record.reportedMinutesRunning ?? 0),
		],
		[
			"hibernated",
			record.minutesHibernated,
			record.minutesHibernated - (record.reportedMinutesHibernated ?? 0),
		],
	];
	return pending
		.filter(([, , minutes]) => minutes > 0)
		.map(([state, total, minutes]) => ({
			externalCustomerId: record.userId,
			externalId: `${serverId}:${bucket}:${state}:${total}`,
			metadata: {
				minutes,
				planId: record.planId ?? "",
				serverId,
				state,
			},
			name: USAGE_EVENT_NAME,
			timestamp: now,
		}));
}

/**
 * Records written before per-bucket reporting existed have no reported
 * counters; treat them as reported so they are never billed twice.
 */
async function markLegacyRecordsReported(): Promise<void> {
	await UsageRecord.updateMany(
		{ reportedMinutesRunning: { $exists: false } },
		[
			{
				$set: {
					reportedMinutesHibernated: "$minutesHibernated",
					reportedMinutesRunning: "$minutesRunning",
				},
			},
		],
		{ updatePipeline: true }
	).exec();
}
