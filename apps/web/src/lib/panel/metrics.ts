import {
	METRICS_RANGES,
	type MetricPoint,
	type MetricSeries,
	type MetricsInsights,
	type MetricsRange,
	MetricsRangeSchema,
} from "@alchemy/shared/metrics";
import type { CreateScheduleInput } from "@alchemy/shared/schedules";

import { formatBytes, formatPercent } from "./format";

/** Metrics charts on Overview (v4 F11). */

export const DEFAULT_METRICS_RANGE: MetricsRange = "24h";
/** Search param holding the selected range (`?range=7d`). */
export const METRICS_RANGE_PARAM = "range";
/** Below this many samples the charts show "Collecting data…". */
export const MIN_CHART_SAMPLES = 3;

export const METRICS_RANGE_OPTIONS: readonly {
	label: string;
	value: MetricsRange;
}[] = [
	{ label: "1h", value: "1h" },
	{ label: "24h", value: "24h" },
	{ label: "7d", value: "7d" },
	{ label: "30d", value: "30d" },
];

export function parseMetricsRange(value: string | null): MetricsRange {
	const parsed = MetricsRangeSchema.safeParse(value);
	return parsed.success ? parsed.data : DEFAULT_METRICS_RANGE;
}

/** Refetch about once per bucket (at most every minute, at least every 15 min). */
export function metricsRefetchInterval(range: MetricsRange): number {
	const bucketMs = METRICS_RANGES[range].bucketSeconds * 1000;
	return Math.min(15 * 60_000, Math.max(60_000, bucketMs));
}

export function hasEnoughSamples(sampleCount: number): boolean {
	return sampleCount >= MIN_CHART_SAMPLES;
}

/** One line of a chart: `null` leaves a gap (no samples in the bucket). */
export function seriesLine(
	points: readonly MetricPoint[] | undefined,
	field: "avg" | "max"
): (number | null)[] {
	return (points ?? []).map((point) => point[field]);
}

export function seriesPeak(points: readonly MetricPoint[] | undefined): number {
	let peak = 0;
	for (const point of points ?? []) {
		peak = Math.max(peak, point.max ?? 0, point.avg ?? 0);
	}
	return peak;
}

/** Latest bucket with data. */
export function latestValue(
	points: readonly MetricPoint[] | undefined
): number | null {
	for (let index = (points?.length ?? 0) - 1; index >= 0; index -= 1) {
		const value = points?.[index]?.avg;
		if (value !== null && value !== undefined) {
			return value;
		}
	}
	return null;
}

export function formatMetricValue(series: MetricSeries, value: number): string {
	switch (series) {
		case "cpu":
			return formatPercent(value);
		case "memory":
		case "disk":
		case "netRx":
		case "netTx":
			return formatBytes(value);
		default:
			return String(Math.round(value));
	}
}

function pad(hour: number): string {
	return `${String(hour).padStart(2, "0")}:00`;
}

export function formatHour(hour: number): string {
	return pad(((hour % 24) + 24) % 24);
}

export const SUGGESTED_HIBERNATE_NAME = "Quiet hours: hibernate";
export const SUGGESTED_WAKE_NAME = "Quiet hours: wake";

/**
 * The schedule pair behind the "suggested hibernate schedule" card:
 * hibernate when the quiet window starts, wake when it ends, daily, in the
 * window's time zone. The hibernate run is skipped while players are on.
 */
export function quietHoursSchedules(
	window: NonNullable<MetricsInsights["hibernateSchedule"]>
): [CreateScheduleInput, CreateScheduleInput] {
	return [
		{
			cron: `0 ${window.startHour} * * *`,
			enabled: true,
			name: SUGGESTED_HIBERNATE_NAME,
			onlyWhenEmpty: true,
			steps: [{ type: "hibernate" }],
			timezone: window.timezone,
		},
		{
			cron: `0 ${window.endHour} * * *`,
			enabled: true,
			name: SUGGESTED_WAKE_NAME,
			onlyWhenEmpty: false,
			steps: [{ type: "wake" }],
			timezone: window.timezone,
		},
	];
}

/**
 * Whether both suggested schedules exist (by name), so the card can hide. With
 * only one, the card stays to finish the setup.
 */
export function hasQuietHoursSchedules(
	schedules: readonly { name: string }[] | undefined
): boolean {
	const names = new Set(schedules?.map((schedule) => schedule.name) ?? []);
	return names.has(SUGGESTED_HIBERNATE_NAME) && names.has(SUGGESTED_WAKE_NAME);
}

/** The suggested schedules not created yet (a retry creates only these). */
export function missingQuietHoursSchedules(
	window: NonNullable<MetricsInsights["hibernateSchedule"]>,
	schedules: readonly { name: string }[] | undefined
): CreateScheduleInput[] {
	const names = new Set(schedules?.map((schedule) => schedule.name) ?? []);
	return quietHoursSchedules(window).filter((input) => !names.has(input.name));
}

/** Axis caption for the start of a range ("24 hours ago"). */
export function rangeCaption(range: MetricsRange): string {
	switch (range) {
		case "1h":
			return "1 hour ago";
		case "7d":
			return "7 days ago";
		case "30d":
			return "30 days ago";
		default:
			return "24 hours ago";
	}
}
