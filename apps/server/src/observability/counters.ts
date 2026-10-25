import {
	Histogram,
	type MetricSample,
	WAKE_TO_READY_BUCKETS_SECONDS,
	type WakeSource,
} from "@alchemy/shared/observability";

/**
 * v6 OBS-2/L13: in-process counters behind `/internal/metrics`. They are
 * per API instance and reset on restart (Prometheus `rate()` handles
 * both); the gauges come from the database on every scrape instead.
 */

type LabelKey = string;

const SEPARATOR = "\u0000";

function key(values: readonly string[]): LabelKey {
	return values.join(SEPARATOR);
}

/** A counter with a fixed label list. */
export class LabeledCounter {
	readonly labels: readonly string[];
	private readonly values = new Map<LabelKey, number>();

	constructor(labels: readonly string[]) {
		this.labels = labels;
	}

	inc(labelValues: Record<string, string>, by = 1): void {
		const values = this.labels.map((label) => labelValues[label] ?? "");
		const id = key(values);
		this.values.set(id, (this.values.get(id) ?? 0) + by);
	}

	samples(): MetricSample[] {
		return [...this.values.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([id, value]) => {
				const values = id.split(SEPARATOR);
				return {
					labels: Object.fromEntries(
						this.labels.map((label, index) => [label, values[index] ?? ""])
					),
					value,
				};
			});
	}

	reset(): void {
		this.values.clear();
	}
}

/** Histograms per label set (the wake-to-ready histogram). */
export class LabeledHistogram {
	readonly labels: readonly string[];
	private readonly buckets: readonly number[];
	private readonly series = new Map<LabelKey, Histogram>();

	constructor(labels: readonly string[], buckets: readonly number[]) {
		this.labels = labels;
		this.buckets = buckets;
	}

	observe(labelValues: Record<string, string>, value: number): void {
		const id = key(this.labels.map((label) => labelValues[label] ?? ""));
		let histogram = this.series.get(id);
		if (!histogram) {
			histogram = new Histogram(this.buckets);
			this.series.set(id, histogram);
		}
		histogram.observe(value);
	}

	samples(): MetricSample[] {
		return [...this.series.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.flatMap(([id, histogram]) => {
				const values = id.split(SEPARATOR);
				return histogram.samples(
					Object.fromEntries(
						this.labels.map((label, index) => [label, values[index] ?? ""])
					)
				);
			});
	}

	reset(): void {
		this.series.clear();
	}
}

/** `alchemy_http_requests_total{method, route, status_class}`. */
export const httpRequests = new LabeledCounter([
	"method",
	"route",
	"status_class",
]);
/** `alchemy_provisioner_jobs_finished_total{kind, result}`. */
export const jobsFinished = new LabeledCounter(["kind", "result"]);
/** `alchemy_notifications_failed_total{kind}`. */
export const notificationsFailed = new LabeledCounter(["kind"]);
/** v7 L3b: `alchemy_waker_auth_previous_total{location}`. */
export const wakerAuthPrevious = new LabeledCounter(["location"]);
/** `alchemy_wake_to_ready_seconds{location, source}`. */
export const wakeToReady = new LabeledHistogram(
	["location", "source"],
	WAKE_TO_READY_BUCKETS_SECONDS
);

/** `2xx`, `4xx`, … of an HTTP status. */
export function statusClass(status: number): string {
	return `${Math.floor(status / 100)}xx`;
}

export function countHttpRequest(
	method: string,
	route: string,
	status: number
): void {
	httpRequests.inc({ method, route, status_class: statusClass(status) });
}

export function countFinishedJob(kind: string, result: string): void {
	jobsFinished.inc({ kind, result });
}

export function countFailedNotification(kind: string): void {
	notificationsFailed.inc({ kind });
}

/** v7 L3b: a waker authenticated with WAKER_TOKEN_PREVIOUS. */
export function countWakerAuthPrevious(location: string): void {
	wakerAuthPrevious.inc({ location });
}

export function observeWakeToReady(
	location: string,
	source: WakeSource,
	seconds: number
): void {
	wakeToReady.observe({ location, source }, seconds);
}

/** Tests: start every counter from zero. */
export function resetCounters(): void {
	httpRequests.reset();
	jobsFinished.reset();
	notificationsFailed.reset();
	wakeToReady.reset();
	wakerAuthPrevious.reset();
}
