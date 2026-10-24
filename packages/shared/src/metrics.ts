import { z } from "zod";

import { PlanIdSchema } from "./plans";

/**
 * Metrics history (v4 F11). The control plane folds the agent's `stats`
 * events into one sample per server per minute (avg + max over the minute)
 * and stores it in the `server_metrics` Mongo time-series collection
 * (`timeField: "at"`, `metaField: "serverId"`, `granularity: "minutes"`),
 * expired per sample by `expireAt = at + plan.metricsRetentionDays` (a TTL
 * index on `expireAt`, since time-series collections only support one
 * collection-wide `expireAfterSeconds`). No agent change: every agent sends
 * `stats` events.
 *
 *   GET /api/servers/:id/metrics?range=24h&series=cpu,memory -> MetricsResponse [console.read]
 *
 * Insights are computed server-side over the last 24 h / 7 d:
 * - upgrade: memory above {@link MEMORY_PRESSURE_PERCENT}% of the limit for
 *   at least {@link MEMORY_PRESSURE_MIN_MINUTES} minutes (not necessarily
 *   contiguous) in the last 24 h -> the next plan with more memory that
 *   supports the game in the server's location.
 * - hibernateSchedule: over the last 7 d (needs >= 5 days of samples),
 *   the longest daily window with no players at all
 *   ({@link suggestQuietWindow}) of at least {@link QUIET_WINDOW_MIN_HOURS}
 *   hours, offered as a schedule pair (hibernate at the start, wake at the
 *   end) in the owner's time zone.
 */

export const METRICS_SAMPLE_INTERVAL_MS = 60_000;
export const METRICS_COLLECTION = "server_metrics";
export const MEMORY_PRESSURE_PERCENT = 90;
export const MEMORY_PRESSURE_MIN_MINUTES = 180;
export const QUIET_WINDOW_MIN_HOURS = 6;
export const QUIET_WINDOW_MIN_DAYS = 5;
/** Responses are cached per server + range for this long. */
export const METRICS_CACHE_TTL_MS = 30_000;

export const METRICS_RANGES = {
	"1h": { bucketSeconds: 60, durationMs: 60 * 60_000 },
	"7d": { bucketSeconds: 60 * 60, durationMs: 7 * 24 * 60 * 60_000 },
	"24h": { bucketSeconds: 5 * 60, durationMs: 24 * 60 * 60_000 },
	"30d": { bucketSeconds: 6 * 60 * 60, durationMs: 30 * 24 * 60 * 60_000 },
} as const;
export type MetricsRange = keyof typeof METRICS_RANGES;
export const MetricsRangeSchema = z.enum(["1h", "24h", "7d", "30d"]);

export const METRIC_SERIES = [
	/** Percent of one core x vcpu (as `Stats.cpuPercent`). */
	"cpu",
	/** Bytes. */
	"memory",
	/** Online players. */
	"players",
	/** Used bytes on the Volume. */
	"disk",
	/** Bytes received per bucket. */
	"netRx",
	/** Bytes sent per bucket. */
	"netTx",
] as const;
export const MetricSeriesSchema = z.enum(METRIC_SERIES);
export type MetricSeries = z.infer<typeof MetricSeriesSchema>;

/** `?series=cpu,memory` (comma separated; default all). */
export const MetricsQuerySchema = z.object({
	range: MetricsRangeSchema.default("24h"),
	series: z
		.string()
		.optional()
		.transform((raw, ctx) => {
			if (!raw) {
				return [...METRIC_SERIES];
			}
			const names = [...new Set(raw.split(",").map((s) => s.trim()))];
			const parsed = z.array(MetricSeriesSchema).safeParse(names);
			if (!parsed.success) {
				ctx.addIssue({ code: "custom", message: "Unknown metric series" });
				return z.NEVER;
			}
			return parsed.data;
		}),
});
export type MetricsQuery = z.input<typeof MetricsQuerySchema>;

/** One stored per-minute sample (the time-series document, minus `_id`). */
export const MetricSampleSchema = z.object({
	at: z.string(),
	cpuAvg: z.number(),
	cpuMax: z.number(),
	diskUsedBytes: z.number(),
	memoryAvgBytes: z.number(),
	memoryLimitBytes: z.number(),
	memoryMaxBytes: z.number(),
	netRxBytes: z.number(),
	netTxBytes: z.number(),
	/** Null when the game reports no player count. */
	playersMax: z.number().nullable(),
});
export type MetricSample = z.infer<typeof MetricSampleSchema>;

/** One bucket of a series: `t` is the bucket start (ISO). */
export const MetricPointSchema = z.object({
	avg: z.number().nullable(),
	max: z.number().nullable(),
	t: z.string(),
});
export type MetricPoint = z.infer<typeof MetricPointSchema>;

export const MetricsInsightsSchema = z.object({
	hibernateSchedule: z
		.object({
			/** Local wall-clock hours (0-23) in `timezone`. */
			endHour: z.number().int().min(0).max(23),
			hours: z.number().int().min(1).max(24),
			startHour: z.number().int().min(0).max(23),
			timezone: z.string(),
		})
		.nullable(),
	upgrade: z
		.object({
			/** Minutes above MEMORY_PRESSURE_PERCENT in the last 24 h. */
			minutesAbove: z.number().int().min(0),
			suggestedPlanId: PlanIdSchema,
		})
		.nullable(),
});
export type MetricsInsights = z.infer<typeof MetricsInsightsSchema>;

export const MetricsResponseSchema = z.object({
	bucketSeconds: z.number().int(),
	from: z.string(),
	insights: MetricsInsightsSchema,
	limits: z.object({
		diskTotalBytes: z.number().nullable(),
		memoryLimitBytes: z.number().nullable(),
		vcpu: z.number(),
	}),
	range: MetricsRangeSchema,
	/** Samples available in the range (charts show "Collecting data…" below 3). */
	sampleCount: z.number().int().min(0),
	/** Only the requested series are present. */
	series: z.partialRecord(MetricSeriesSchema, z.array(MetricPointSchema)),
	to: z.string(),
});
export type MetricsResponse = z.infer<typeof MetricsResponseSchema>;

/**
 * Longest circular run of hours with zero players. `hourlyMaxPlayers` has
 * 24 entries (index = hour of day, already shifted to the owner's time
 * zone; value = max players seen in that hour over the window). Returns
 * null when no run reaches `minHours` or every hour is quiet (the server
 * is unused; auto-hibernate already covers it).
 */
export function suggestQuietWindow(
	hourlyMaxPlayers: readonly number[],
	minHours: number = QUIET_WINDOW_MIN_HOURS
): { endHour: number; hours: number; startHour: number } | null {
	if (hourlyMaxPlayers.length !== 24) {
		throw new Error("suggestQuietWindow needs 24 hourly values");
	}
	if (hourlyMaxPlayers.every((value) => value === 0)) {
		return null;
	}
	let best: { hours: number; startHour: number } | null = null;
	for (const [start, value] of hourlyMaxPlayers.entries()) {
		const previous = hourlyMaxPlayers[(start + 23) % 24] ?? 0;
		if (value !== 0 || previous === 0) {
			continue;
		}
		let hours = 0;
		while (hours < 24 && hourlyMaxPlayers[(start + hours) % 24] === 0) {
			hours += 1;
		}
		if (!best || hours > best.hours) {
			best = { hours, startHour: start };
		}
	}
	if (!best || best.hours < minHours) {
		return null;
	}
	return {
		endHour: (best.startHour + best.hours) % 24,
		hours: best.hours,
		startHour: best.startHour,
	};
}

/** Minutes in `samples` with average memory above MEMORY_PRESSURE_PERCENT of the limit. */
export function memoryPressureMinutes(
	samples: readonly Pick<MetricSample, "memoryAvgBytes" | "memoryLimitBytes">[]
): number {
	return samples.filter(
		(sample) =>
			sample.memoryLimitBytes > 0 &&
			(sample.memoryAvgBytes / sample.memoryLimitBytes) * 100 >
				MEMORY_PRESSURE_PERCENT
	).length;
}
