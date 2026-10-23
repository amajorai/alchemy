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
/** Outbox retry backoff: 5 min · 2^attempts, capped at 6 h. */
const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 6 * 60 * 60_000;
/** A record rejected alone (4xx) this many times is dead-lettered. */
export const MAX_REJECTED_ATTEMPTS = 10;

/** Delay before the next ingest attempt after `attempts` failures. */
export function usageBackoffMs(attempts: number): number {
	return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts), BACKOFF_MAX_MS);
}

/** Polar answered 4xx (validation): retrying the same payload will not help. */
export function isClientRejection(error: unknown): boolean {
	const status = (error as { statusCode?: unknown } | null)?.statusCode;
	return typeof status === "number" && status >= 400 && status < 500;
}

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
	private lastTick: number;
	private readonly polar: PolarClient;
	private running = false;
	private migrated = false;

	/** `since`: when minutes start accruing (tests pin it; `start()` resets it). */
	constructor(polar: PolarClient, since: number = Date.now()) {
		this.polar = polar;
		this.lastTick = since;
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
								// Keyed by plan too: after a mid-hour plan change the
								// next tick opens a bucket billed at the new plan.
								filter: {
									periodStart,
									planId: server.planId ?? null,
									serverId: server._id,
								},
								update: {
									$inc: {
										minutesHibernated: state === "hibernated" ? minutes : 0,
										minutesRunning: state === "running" ? minutes : 0,
									},
									// Outbox: new minutes are pending until ingested.
									$set: { status: "pending" },
									$setOnInsert: {
										planScopedIds: true,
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
	 * Drain the outbox: ingest every `pending` bucket whose backoff elapsed
	 * (this tick's and earlier ones whose ingest failed). Before ingesting, each
	 * record's cumulative totals are frozen as its in-flight segment; until
	 * Polar acknowledges it, every retry resends exactly that segment (same
	 * event id, same minutes), so a resend after an ambiguous failure (timeout
	 * after Polar stored the batch) is deduplicated. Minutes that accrue
	 * meanwhile are sent as the next segment once this one is acknowledged.
	 * A 4xx on a batch falls back to
	 * per-record ingest to isolate a poison record. Returns the number of
	 * events ingested.
	 */
	private async report(now: Date): Promise<number> {
		const records = await UsageRecord.find({
			$or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
			periodStart: { $gte: new Date(now.getTime() - REPORT_WINDOW_MS) },
			status: "pending",
		})
			.sort({ periodStart: 1 })
			.lean<UsageRecordLean[]>()
			.exec();
		let sent = 0;
		for (let i = 0; i < records.length; i += RECORDS_PER_BATCH) {
			const batch = records.slice(i, i + RECORDS_PER_BATCH);
			await freezeInflight(batch);
			const events = batch.flatMap((record) => usageEvents(record, now));
			if (events.length === 0) {
				await markSent(batch, now);
				continue;
			}
			try {
				await this.polar.events.ingest({ events });
				await markSent(batch, now);
				sent += events.length;
				continue;
			} catch (error) {
				if (!isClientRejection(error) || batch.length === 1) {
					log.error("polar usage ingest failed", {
						error: errorMessage(error),
						events: events.length,
					});
					await markFailed(batch, error, now);
					if (!isClientRejection(error)) {
						// Polar unreachable: stop for this tick, retry after the backoff.
						break;
					}
					continue;
				}
			}
			sent += await this.reportIndividually(batch, now);
		}
		return sent;
	}

	/** Per-record ingest after a batch was rejected (isolates the poison record). */
	private async reportIndividually(
		batch: UsageRecordLean[],
		now: Date
	): Promise<number> {
		let sent = 0;
		for (const record of batch) {
			const events = usageEvents(record, now);
			try {
				if (events.length > 0) {
					await this.polar.events.ingest({ events });
				}
				await markSent([record], now);
				sent += events.length;
			} catch (error) {
				await markFailed([record], error, now);
				if (!isClientRejection(error)) {
					break;
				}
			}
		}
		return sent;
	}
}

type UsageRecordLean = UsageRecordFields & { _id: unknown };

/** Totals of the segment being ingested (frozen, or the current ones). */
function sentTotals(record: UsageRecordLean): {
	hibernated: number;
	running: number;
} {
	return {
		hibernated: record.inflightMinutesHibernated ?? record.minutesHibernated,
		running: record.inflightMinutesRunning ?? record.minutesRunning,
	};
}

/**
 * Freeze the current totals as the in-flight segment of records that have
 * none yet (records with one keep it: a retry must resend the same segment).
 * Mutates the in-memory records to match what is stored.
 */
async function freezeInflight(records: UsageRecordLean[]): Promise<void> {
	const fresh = records.filter(
		(record) =>
			(record.inflightMinutesRunning ?? null) === null ||
			(record.inflightMinutesHibernated ?? null) === null
	);
	if (fresh.length === 0) {
		return;
	}
	await UsageRecord.bulkWrite(
		fresh.map((record) => ({
			updateOne: {
				filter: { _id: record._id, inflightMinutesRunning: null },
				update: {
					$set: {
						inflightMinutesHibernated: record.minutesHibernated,
						inflightMinutesRunning: record.minutesRunning,
					},
				},
			},
		}))
	);
	for (const record of fresh) {
		record.inflightMinutesHibernated ??= record.minutesHibernated;
		record.inflightMinutesRunning ??= record.minutesRunning;
	}
}

/**
 * Record what was ingested. The reported counters advance to the in-flight
 * segment's totals (so the next event carries only newer minutes) and the
 * segment is cleared; the record becomes `sent` only when no minutes
 * accrued beyond the segment.
 */
async function markSent(records: UsageRecordLean[], now: Date): Promise<void> {
	if (records.length === 0) {
		return;
	}
	await UsageRecord.bulkWrite(
		records.flatMap((record) => {
			const sent = sentTotals(record);
			return [
				{
					updateOne: {
						filter: { _id: record._id },
						update: {
							$max: {
								reportedMinutesHibernated: sent.hibernated,
								reportedMinutesRunning: sent.running,
							},
							$set: {
								attempts: 0,
								inflightMinutesHibernated: null,
								inflightMinutesRunning: null,
								lastError: null,
								nextAttemptAt: null,
								reportedAt: now,
							},
						},
					},
				},
				{
					updateOne: {
						filter: {
							_id: record._id,
							minutesHibernated: sent.hibernated,
							minutesRunning: sent.running,
						},
						update: { $set: { status: "sent" } },
					},
				},
			];
		})
	);
}

/** Back off (or dead-letter a record that Polar keeps rejecting on its own). */
async function markFailed(
	records: UsageRecordLean[],
	error: unknown,
	now: Date
): Promise<void> {
	const message = errorMessage(error).slice(0, 500);
	const rejectedAlone = records.length === 1 && isClientRejection(error);
	await UsageRecord.bulkWrite(
		records.map((record) => {
			const attempts = (record.attempts ?? 0) + 1;
			if (rejectedAlone && attempts >= MAX_REJECTED_ATTEMPTS) {
				log.error("usage record dead-lettered after repeated rejections", {
					attempts,
					error: message,
					periodStart: record.periodStart.toISOString(),
					serverId: record.serverId.toString(),
				});
				// Write the poison segment off (reported = its totals) so minutes
				// accruing later are sent as a fresh segment, not this one again.
				const sent = sentTotals(record);
				return {
					updateOne: {
						filter: { _id: record._id },
						update: {
							$max: {
								reportedMinutesHibernated: sent.hibernated,
								reportedMinutesRunning: sent.running,
							},
							$set: {
								attempts: 0,
								inflightMinutesHibernated: null,
								inflightMinutesRunning: null,
								lastError: message,
								nextAttemptAt: null,
								status: "sent",
							},
						},
					},
				};
			}
			return {
				updateOne: {
					filter: { _id: record._id },
					update: {
						$inc: { attempts: 1 },
						$set: {
							lastError: message,
							nextAttemptAt: new Date(
								now.getTime() + usageBackoffMs(record.attempts ?? 0)
							),
						},
					},
				},
			};
		})
	);
}

/**
 * Events of a record's in-flight segment. The id is deterministic per
 * (server, bucket, plan, state, segment total), so resends dedupe in Polar;
 * the plan segment keeps two plan buckets of one hour from colliding.
 */
function usageEvents(record: UsageRecordLean, now: Date) {
	const serverId = record.serverId.toString();
	const bucket = record.periodStart.toISOString();
	const scope = record.planScopedIds
		? `${serverId}:${bucket}:${record.planId ?? ""}`
		: `${serverId}:${bucket}`;
	const sent = sentTotals(record);
	const pending: [UsageState, number, number][] = [
		[
			"running",
			sent.running,
			sent.running - (record.reportedMinutesRunning ?? 0),
		],
		[
			"hibernated",
			sent.hibernated,
			sent.hibernated - (record.reportedMinutesHibernated ?? 0),
		],
	];
	return pending
		.filter(([, , minutes]) => minutes > 0)
		.map(([state, total, minutes]) => ({
			externalCustomerId: record.userId,
			externalId: `${scope}:${state}:${total}`,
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
	// Outbox fields (F7b): fully reported records are sent, the rest pending.
	await UsageRecord.updateMany(
		{ status: { $exists: false } },
		[
			{
				$set: {
					attempts: 0,
					lastError: null,
					nextAttemptAt: null,
					status: {
						$cond: [
							{
								$and: [
									{ $gte: ["$reportedMinutesRunning", "$minutesRunning"] },
									{
										$gte: ["$reportedMinutesHibernated", "$minutesHibernated"],
									},
								],
							},
							"sent",
							"pending",
						],
					},
				},
			},
		],
		{ updatePipeline: true }
	).exec();
}
