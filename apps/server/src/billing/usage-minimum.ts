import type { PolarClient } from "@alchemy/auth/lib/payments";
import {
	UsageMinimum,
	type UsageMinimumFields,
} from "@alchemy/db/models/usage-minimum.model";
import {
	UsageRecord,
	type UsageRecordFields,
} from "@alchemy/db/models/usage-record.model";
import {
	getPlan,
	STATIC_IP_ADDON,
	USAGE_MINIMUM_MONTHLY_CENTS,
	usageRateCents,
} from "@alchemy/shared/plans";
import type { Types } from "mongoose";

import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("billing.usage-minimum");

/** Polar event carrying a month's shortfall (`metadata.cents`). */
export const USAGE_MINIMUM_EVENT_NAME = "gameserver.minimum";
/** A month is settled this long after it ended (late meter ticks). */
export const SETTLE_AFTER_MONTH_END_MS = 60 * 60_000;
/** Shortfall rows ingested per call. */
const MINIMUM_BATCH = 100;
/** Retry backoff after a failed ingest: 30 min · 2^attempts, capped at 12 h. */
const BACKOFF_BASE_MS = 30 * 60_000;
const BACKOFF_MAX_MS = 12 * 60 * 60_000;

/** `YYYY-MM` (UTC) of a date. */
export function monthKey(date: Date): string {
	return date.toISOString().slice(0, 7);
}

/** Start (inclusive) and end (exclusive) of a `YYYY-MM` month, UTC. */
export function monthRange(month: string): { end: Date; start: Date } {
	const [year = 1970, mon = 1] = month.split("-").map(Number);
	return {
		end: new Date(Date.UTC(year, mon, 1)),
		start: new Date(Date.UTC(year, mon - 1, 1)),
	};
}

/** The month before the one containing `now`. */
export function previousMonth(now: Date): string {
	return monthKey(
		new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
	);
}

type RecordLean = Pick<
	UsageRecordFields,
	| "minutesHibernated"
	| "minutesRunning"
	| "minutesStaticIp"
	| "planId"
	| "userId"
>;

/** Metered cents of one usage bucket (running + hibernated + static IP). */
export function recordCents(record: RecordLean): number {
	const plan = record.planId ? getPlan(record.planId) : undefined;
	const staticIp =
		((record.minutesStaticIp ?? 0) * STATIC_IP_ADDON.priceHourlyCents) / 60;
	if (!plan) {
		return staticIp;
	}
	return (
		(record.minutesRunning * usageRateCents(plan, "running")) / 60 +
		(record.minutesHibernated * usageRateCents(plan, "hibernated")) / 60 +
		staticIp
	);
}

/** The shortfall to the monthly minimum (whole cents, ≥ 0). */
export function minimumShortfallCents(meteredCents: number): number {
	return Math.max(0, Math.ceil(USAGE_MINIMUM_MONTHLY_CENTS - meteredCents));
}

/**
 * v5: settle `month` (default: the previous UTC month): every user with
 * usage buckets in it whose metered usage is below
 * `USAGE_MINIMUM_MONTHLY_CENTS` gets one `usage_minimums` row with the
 * shortfall (idempotent: one row per user and month). Returns rows created.
 */
export async function settleUsageMinimums(
	now = new Date(),
	month = previousMonth(now)
): Promise<number> {
	const { end, start } = monthRange(month);
	// The last hour's minutes are metered on the next ticks: wait for them.
	if (end.getTime() + SETTLE_AFTER_MONTH_END_MS > now.getTime()) {
		return 0;
	}
	const records = await UsageRecord.find({
		periodStart: { $gte: start, $lt: end },
	})
		.select({
			minutesHibernated: 1,
			minutesRunning: 1,
			minutesStaticIp: 1,
			planId: 1,
			userId: 1,
		})
		.lean<RecordLean[]>()
		.exec();
	const byUser = new Map<string, number>();
	for (const record of records) {
		byUser.set(
			record.userId,
			(byUser.get(record.userId) ?? 0) + recordCents(record)
		);
	}
	let created = 0;
	for (const [userId, metered] of byUser) {
		const shortfall = minimumShortfallCents(metered);
		if (shortfall <= 0) {
			continue;
		}
		const result = await UsageMinimum.updateOne(
			{ month, userId },
			{
				$setOnInsert: {
					meteredCents: Math.round(metered * 100) / 100,
					month,
					shortfallCents: shortfall,
					status: "pending",
					userId,
				},
			},
			{ upsert: true }
		).exec();
		created += result.upsertedCount;
	}
	return created;
}

/** Ingest pending shortfalls into Polar (deduplicated by event id). */
export async function reportUsageMinimums(
	polar: PolarClient,
	now = new Date()
): Promise<number> {
	const rows = await UsageMinimum.find({
		$or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
		status: "pending",
	})
		.limit(MINIMUM_BATCH)
		.lean<(UsageMinimumFields & { _id: Types.ObjectId })[]>()
		.exec();
	if (rows.length === 0) {
		return 0;
	}
	const events = rows.map((row) => ({
		externalCustomerId: row.userId,
		externalId: `minimum:${row.userId}:${row.month}`,
		metadata: {
			cents: row.shortfallCents,
			meteredCents: row.meteredCents,
			month: row.month,
		},
		name: USAGE_MINIMUM_EVENT_NAME,
		timestamp: now,
	}));
	try {
		await polar.events.ingest({ events });
	} catch (error) {
		const message = errorMessage(error).slice(0, 500);
		log.error("usage minimum ingest failed", {
			error: message,
			rows: rows.length,
		});
		await UsageMinimum.bulkWrite(
			rows.map((row) => ({
				updateOne: {
					filter: { _id: row._id },
					update: {
						$inc: { attempts: 1 },
						$set: {
							lastError: message,
							nextAttemptAt: new Date(
								now.getTime() +
									Math.min(
										BACKOFF_BASE_MS * 2 ** (row.attempts ?? 0),
										BACKOFF_MAX_MS
									)
							),
						},
					},
				},
			}))
		);
		return 0;
	}
	await UsageMinimum.updateMany(
		{ _id: { $in: rows.map((row) => row._id) } },
		{
			$set: {
				lastError: null,
				nextAttemptAt: null,
				reportedAt: now,
				status: "sent",
			},
		}
	).exec();
	return events.length;
}

/** Months this process already settled (settling is idempotent anyway). */
const settledMonths = new Set<string>();

/** Settle the previous month (once per process) and report what is pending. */
export async function settleAndReportMinimums(
	polar: PolarClient,
	now = new Date()
): Promise<number> {
	const month = previousMonth(now);
	if (!settledMonths.has(month)) {
		const { end } = monthRange(month);
		if (end.getTime() + SETTLE_AFTER_MONTH_END_MS <= now.getTime()) {
			await settleUsageMinimums(now, month);
			settledMonths.add(month);
		}
	}
	return await reportUsageMinimums(polar, now);
}
