import { z } from "zod";

import type { HealthReadyDto } from "./api";

/**
 * Platform observability (v6 OBS-1, OBS-2, OBS-3, L12/M16, L13).
 *
 * - **Log drain (OBS-1):** the API ships its evlog wide events to the
 *   drains named in {@link LOG_DRAIN_ENV}.drain (comma list of
 *   {@link LOG_DRAIN_KINDS}); unset = journal only, as before. Each drain
 *   reads evlog's own env names ({@link LOG_DRAIN_REQUIRED_ENV}).
 *   `sentry` doubles as error tracking (error-level events only).
 * - **Metrics (OBS-2/L13):** `GET /internal/metrics` with
 *   `Authorization: Bearer <METRICS_TOKEN>` serves the Prometheus text
 *   format ({@link renderPrometheus}) of {@link PLATFORM_METRICS}. 404 when
 *   `METRICS_TOKEN` is unset.
 * - **Watchdog (OBS-2/OBS-3):** every {@link PLATFORM_ALERT_CHECK_INTERVAL_MS}
 *   one API instance (a `platform_locks` lease) evaluates
 *   {@link platformAlertsFromHealth} on its own readiness report and
 *   alerts the operators (ADMIN_EMAILS mail, plus `OPS_ALERT_WEBHOOK_URL`
 *   when set) when an alert opens, again every
 *   {@link PLATFORM_ALERT_REPEAT_MS} while it stays open, and once when it
 *   resolves. External uptime monitoring of `/health/ready` is an ops task
 *   (the watchdog cannot report its own outage).
 * - **Status page (L12/M16):** `GET /api/status` (public, cached
 *   {@link PLATFORM_STATUS_CACHE_SECONDS}) answers
 *   {@link PlatformStatusDtoSchema} from {@link platformStatusFromHealth};
 *   the web app renders it at `/status` unless `STATUS_PAGE_URL` points to
 *   a hosted page.
 */

// ---------------------------------------------------------------------------
// Log drains (OBS-1)
// ---------------------------------------------------------------------------

export const LOG_DRAIN_KINDS = ["otlp", "axiom", "sentry"] as const;
export const LogDrainKindSchema = z.enum(LOG_DRAIN_KINDS);
export type LogDrainKind = z.infer<typeof LogDrainKindSchema>;

/** Env names of the API (and optionally the waker) for log shipping and alerts. */
export const LOG_DRAIN_ENV = {
	/** Comma separated {@link LOG_DRAIN_KINDS}; unset or empty = no drain. */
	drain: "LOG_DRAIN",
	/** Optional Discord or Slack incoming webhook for operator alerts. */
	opsAlertWebhook: "OPS_ALERT_WEBHOOK_URL",
} as const;

/** Env each drain needs (evlog adapter names). */
export const LOG_DRAIN_REQUIRED_ENV: Record<LogDrainKind, readonly string[]> = {
	axiom: ["AXIOM_TOKEN", "AXIOM_DATASET"],
	otlp: ["OTEL_EXPORTER_OTLP_ENDPOINT"],
	sentry: ["SENTRY_DSN"],
};

/** Optional env per drain, passed through when set. */
export const LOG_DRAIN_OPTIONAL_ENV: Record<LogDrainKind, readonly string[]> = {
	axiom: [],
	otlp: ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_SERVICE_NAME"],
	sentry: ["SENTRY_ENVIRONMENT", "SENTRY_RELEASE"],
};

export interface LogDrainConfig {
	kinds: LogDrainKind[];
	/** Required env names that are unset, per configured drain. */
	missing: { env: string; kind: LogDrainKind }[];
	/** Names in `LOG_DRAIN` that are not drains (the API refuses to boot). */
	unknown: string[];
}

/**
 * Parse `LOG_DRAIN` against `env`. The API fails fast in production when
 * `unknown` or `missing` is non-empty, and logs a warning elsewhere.
 */
export function parseLogDrains(
	env: Record<string, string | undefined>
): LogDrainConfig {
	const names = (env[LOG_DRAIN_ENV.drain] ?? "")
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name.length > 0 && name !== "none");
	const kinds: LogDrainKind[] = [];
	const unknown: string[] = [];
	for (const name of new Set(names)) {
		const parsed = LogDrainKindSchema.safeParse(name);
		if (parsed.success) {
			kinds.push(parsed.data);
		} else {
			unknown.push(name);
		}
	}
	const missing = kinds.flatMap((kind) =>
		LOG_DRAIN_REQUIRED_ENV[kind]
			.filter((name) => !env[name]?.trim())
			.map((name) => ({ env: name, kind }))
	);
	return { kinds, missing, unknown };
}

// ---------------------------------------------------------------------------
// Prometheus metrics (OBS-2 / L13)
// ---------------------------------------------------------------------------

export const METRICS_PATH = "/internal/metrics";
export const METRICS_TOKEN_ENV = "METRICS_TOKEN";
export const PROMETHEUS_CONTENT_TYPE =
	"text/plain; version=0.0.4; charset=utf-8";

export type MetricType = "counter" | "gauge" | "histogram";

export interface MetricDefinition {
	help: string;
	labels: readonly string[];
	type: MetricType;
}

/** How a wake started (label `source` of the wake histogram). */
export const WAKE_SOURCES = [
	"manual",
	"waker",
	"schedule",
	"public",
	"api",
] as const;
export const WakeSourceSchema = z.enum(WAKE_SOURCES);
export type WakeSource = z.infer<typeof WakeSourceSchema>;

/** Buckets (seconds) of `alchemy_wake_to_ready_seconds`. */
export const WAKE_TO_READY_BUCKETS_SECONDS = [
	15, 30, 45, 60, 90, 120, 180, 300, 600, 1200,
] as const;

/**
 * Every metric `/internal/metrics` exposes. Names, types and label sets
 * are the contract dashboards and alert rules are written against: only
 * add, never rename. `alchemy_wake_to_ready_seconds` measures from the
 * wake request (job created) to the agent reporting the game `running`.
 */
export const PLATFORM_METRICS = {
	alchemy_agents_connected: {
		help: "Agents with an open tunnel on this instance.",
		labels: [],
		type: "gauge",
	},
	alchemy_agents_unreachable: {
		help: "Active servers whose agent is not connected.",
		labels: [],
		type: "gauge",
	},
	alchemy_capacity_ratio: {
		help: "Hetzner account usage divided by its limit, per resource.",
		labels: ["resource"],
		type: "gauge",
	},
	alchemy_http_requests_total: {
		help: "HTTP requests by method, registry route and status class.",
		labels: ["method", "route", "status_class"],
		type: "counter",
	},
	alchemy_notifications_failed_total: {
		help: "Failed notification delivery attempts by channel kind.",
		labels: ["kind"],
		type: "counter",
	},
	alchemy_platform_alerts_open: {
		help: "Open watchdog alerts by kind.",
		labels: ["kind"],
		type: "gauge",
	},
	alchemy_provisioner_jobs: {
		help: "Provision jobs by status (queued, running).",
		labels: ["status"],
		type: "gauge",
	},
	alchemy_provisioner_jobs_finished_total: {
		help: "Finished provision jobs by kind and result (succeeded, failed, canceled).",
		labels: ["kind", "result"],
		type: "counter",
	},
	alchemy_provisioner_oldest_queued_seconds: {
		help: "Age of the oldest queued provision job (0 when none).",
		labels: [],
		type: "gauge",
	},
	alchemy_servers: {
		help: "Game servers by status.",
		labels: ["status"],
		type: "gauge",
	},
	alchemy_state_backup_age_seconds: {
		help: "Seconds since the last Alchemy state backup (-1 when unknown).",
		labels: [],
		type: "gauge",
	},
	alchemy_usage_pending_1h: {
		help: "Usage records not reported to Polar for over an hour.",
		labels: [],
		type: "gauge",
	},
	alchemy_wake_to_ready_seconds: {
		help: "Seconds from a wake request to the game running.",
		labels: ["location", "source"],
		type: "histogram",
	},
	alchemy_waker_auth_previous_total: {
		help: "Waker requests authenticated with WAKER_TOKEN_PREVIOUS (rotation in progress).",
		labels: ["location"],
		type: "counter",
	},
	alchemy_waker_last_poll_seconds: {
		help: "Seconds since the waker of a location last polled.",
		labels: ["location"],
		type: "gauge",
	},
} as const satisfies Record<string, MetricDefinition>;
export type PlatformMetricName = keyof typeof PLATFORM_METRICS;

export interface MetricSample {
	labels?: Record<string, string>;
	/** Suffix for histogram series: `_bucket`, `_sum`, `_count`. */
	suffix?: "_bucket" | "_sum" | "_count";
	value: number;
}

export interface MetricFamily {
	name: PlatformMetricName;
	samples: readonly MetricSample[];
}

function escapeLabelValue(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("\n", "\\n")
		.replaceAll('"', '\\"');
}

function formatValue(value: number): string {
	if (Number.isNaN(value)) {
		return "NaN";
	}
	if (value === Number.POSITIVE_INFINITY) {
		return "+Inf";
	}
	if (value === Number.NEGATIVE_INFINITY) {
		return "-Inf";
	}
	return String(value);
}

function formatLabels(labels: Record<string, string> | undefined): string {
	const entries = Object.entries(labels ?? {});
	if (entries.length === 0) {
		return "";
	}
	const parts = entries.map(
		([key, value]) => `${key}="${escapeLabelValue(value)}"`
	);
	return `{${parts.join(",")}}`;
}

/**
 * Prometheus text exposition (0.0.4) of `families`, each with its
 * `# HELP` / `# TYPE` from {@link PLATFORM_METRICS}. Families are sorted
 * by name; the output ends with a newline.
 */
export function renderPrometheus(families: readonly MetricFamily[]): string {
	const lines: string[] = [];
	const sorted = [...families].sort((a, b) => a.name.localeCompare(b.name));
	for (const family of sorted) {
		const definition: MetricDefinition = PLATFORM_METRICS[family.name];
		lines.push(`# HELP ${family.name} ${definition.help}`);
		lines.push(`# TYPE ${family.name} ${definition.type}`);
		for (const sample of family.samples) {
			lines.push(
				`${family.name}${sample.suffix ?? ""}${formatLabels(sample.labels)} ${formatValue(sample.value)}`
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

/** In-memory histogram for one label set (cumulative buckets, per instance). */
export class Histogram {
	readonly buckets: readonly number[];
	private readonly counts: number[];
	private count = 0;
	private sum = 0;

	constructor(buckets: readonly number[]) {
		this.buckets = [...buckets].sort((a, b) => a - b);
		this.counts = this.buckets.map(() => 0);
	}

	observe(value: number): void {
		if (!Number.isFinite(value)) {
			return;
		}
		this.count += 1;
		this.sum += value;
		for (const [index, bound] of this.buckets.entries()) {
			if (value <= bound) {
				this.counts[index] = (this.counts[index] ?? 0) + 1;
			}
		}
	}

	/** `_bucket` (with `le`, including `+Inf`), `_sum` and `_count` samples. */
	samples(labels: Record<string, string> = {}): MetricSample[] {
		const buckets: MetricSample[] = this.buckets.map((bound, index) => ({
			labels: { ...labels, le: String(bound) },
			suffix: "_bucket",
			value: this.counts[index] ?? 0,
		}));
		return [
			...buckets,
			{
				labels: { ...labels, le: "+Inf" },
				suffix: "_bucket",
				value: this.count,
			},
			{ labels, suffix: "_sum", value: this.sum },
			{ labels, suffix: "_count", value: this.count },
		];
	}
}

// ---------------------------------------------------------------------------
// Watchdog alerts (OBS-2 / OBS-3)
// ---------------------------------------------------------------------------

export const PLATFORM_ALERT_KINDS = [
	/** Mongo unreachable from the API. */
	"mongo_down",
	/** `/health/ready` is not ok for another reason (a loop stopped ticking). */
	"not_ready",
	/** A launch waker zone has not polled for {@link PLATFORM_ALERT_THRESHOLDS}.wakerStaleSeconds. */
	"waker_stale",
	/** The oldest queued provision job is older than the threshold. */
	"provisioner_backlog",
	/** Usage records are stuck (not reported to Polar for over an hour). */
	"usage_backlog",
	/** The Alchemy state backup is older than the threshold, or never ran. */
	"state_backup_stale",
] as const;
export const PlatformAlertKindSchema = z.enum(PLATFORM_ALERT_KINDS);
export type PlatformAlertKind = z.infer<typeof PlatformAlertKindSchema>;

export const PLATFORM_ALERT_THRESHOLDS = {
	provisionerQueuedAgeSeconds: 15 * 60,
	/** The state backup timer runs daily. */
	stateBackupMaxAgeHours: 26,
	/** Any record older than an hour. */
	usagePendingCount: 1,
	/** Wakers poll every few seconds; 5 minutes silent = wake-on-connect is down. */
	wakerStaleSeconds: 300,
} as const;

export const PLATFORM_ALERT_CHECK_INTERVAL_MS = 60_000;
/** An open alert is re-sent this often. */
export const PLATFORM_ALERT_REPEAT_MS = 6 * 60 * 60_000;

export const PlatformAlertSeveritySchema = z.enum(["warning", "critical"]);
export type PlatformAlertSeverity = z.infer<typeof PlatformAlertSeveritySchema>;

export const PlatformAlertSchema = z.object({
	/** Dedupe key: the kind, plus `:<location>` for waker alerts. */
	key: z.string(),
	kind: PlatformAlertKindSchema,
	message: z.string(),
	severity: PlatformAlertSeveritySchema,
});
export type PlatformAlert = z.infer<typeof PlatformAlertSchema>;

export interface PlatformAlertOptions {
	/**
	 * Locations that must have a polling waker (the locations of the
	 * deployed wakers, e.g. from `WAKER_LOCATIONS`); a location missing from
	 * `health.wakers` counts as stale. Empty = only check the reported ones.
	 */
	expectedWakerLocations?: readonly string[];
	now?: Date;
	thresholds?: Partial<typeof PLATFORM_ALERT_THRESHOLDS>;
}

const HOUR_MS = 60 * 60_000;

function wakerAlerts(
	health: HealthReadyDto,
	staleSeconds: number,
	expected: readonly string[]
): PlatformAlert[] {
	const locations = new Set([...Object.keys(health.wakers), ...expected]);
	const alerts: PlatformAlert[] = [];
	for (const location of [...locations].sort()) {
		const age = health.wakers[location];
		if (age === undefined) {
			alerts.push({
				key: `waker_stale:${location}`,
				kind: "waker_stale",
				message: `The ${location} waker has never polled; wake-on-connect is down there.`,
				severity: "critical",
			});
		} else if (age > staleSeconds) {
			alerts.push({
				key: `waker_stale:${location}`,
				kind: "waker_stale",
				message: `The ${location} waker last polled ${Math.round(age / 60)} min ago; wake-on-connect is down there.`,
				severity: "critical",
			});
		}
	}
	return alerts;
}

function stateBackupAlert(
	health: HealthReadyDto,
	now: Date,
	maxAgeHours: number
): PlatformAlert | null {
	const last = health.state.lastBackupAt;
	const ageMs = last ? now.getTime() - new Date(last).getTime() : null;
	if (ageMs !== null && ageMs <= maxAgeHours * HOUR_MS) {
		return null;
	}
	return {
		key: "state_backup_stale",
		kind: "state_backup_stale",
		message:
			ageMs === null
				? "No Alchemy state backup has been recorded."
				: `The last Alchemy state backup is ${Math.round(ageMs / HOUR_MS)} h old.`,
		severity: "warning",
	};
}

/**
 * Alerts implied by a readiness report. Pure: the watchdog keeps the open
 * set and decides when to (re)send. A draining instance reports nothing.
 */
export function platformAlertsFromHealth(
	health: HealthReadyDto,
	options: PlatformAlertOptions = {}
): PlatformAlert[] {
	if (health.draining) {
		return [];
	}
	const now = options.now ?? new Date();
	const t = { ...PLATFORM_ALERT_THRESHOLDS, ...options.thresholds };
	if (!health.mongo.ok) {
		return [
			{
				key: "mongo_down",
				kind: "mongo_down",
				message: "The API cannot reach MongoDB.",
				severity: "critical",
			},
		];
	}
	const alerts: PlatformAlert[] = [];
	if (!health.ok) {
		alerts.push({
			key: "not_ready",
			kind: "not_ready",
			message: "/health/ready is failing: a background loop stopped ticking.",
			severity: "critical",
		});
	}
	alerts.push(
		...wakerAlerts(
			health,
			t.wakerStaleSeconds,
			options.expectedWakerLocations ?? []
		)
	);
	const queuedAge = health.provisioner.oldestQueuedAgeSec;
	if (queuedAge !== null && queuedAge > t.provisionerQueuedAgeSeconds) {
		alerts.push({
			key: "provisioner_backlog",
			kind: "provisioner_backlog",
			message: `The oldest queued provision job is ${Math.round(queuedAge / 60)} min old (${health.provisioner.queued} queued).`,
			severity: "critical",
		});
	}
	if (health.usage.pendingOlderThan1h >= t.usagePendingCount) {
		alerts.push({
			key: "usage_backlog",
			kind: "usage_backlog",
			message: `${health.usage.pendingOlderThan1h} usage records have not reached Polar for over an hour.`,
			severity: "warning",
		});
	}
	const backup = stateBackupAlert(health, now, t.stateBackupMaxAgeHours);
	if (backup) {
		alerts.push(backup);
	}
	return alerts;
}

// ---------------------------------------------------------------------------
// Public status (L12 / M16)
// ---------------------------------------------------------------------------

export const PLATFORM_STATUS_CACHE_SECONDS = 30;
/** Days of uptime history `/api/status` returns. */
export const STATUS_HISTORY_DAYS = 90;

export const ComponentStatusSchema = z.enum([
	"operational",
	"degraded",
	"outage",
]);
export type ComponentStatus = z.infer<typeof ComponentStatusSchema>;

export const PLATFORM_COMPONENTS = {
	api: { label: "Dashboard and API" },
	provisioning: { label: "Server creation and changes" },
	wake: { label: "Wake on connect" },
} as const;
export type PlatformComponentId = keyof typeof PLATFORM_COMPONENTS;
export const PlatformComponentIdSchema = z.enum(
	Object.keys(PLATFORM_COMPONENTS) as [
		PlatformComponentId,
		...PlatformComponentId[],
	]
);

export const PlatformComponentDtoSchema = z.object({
	id: PlatformComponentIdSchema,
	label: z.string(),
	status: ComponentStatusSchema,
});
export type PlatformComponentDto = z.infer<typeof PlatformComponentDtoSchema>;

/** One day of history: share of samples where the overall status was operational. */
export const UptimeDaySchema = z.object({
	/** `YYYY-MM-DD` (UTC). */
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	/** 0..100, null when no samples exist for the day. */
	uptimePct: z.number().min(0).max(100).nullable(),
	worst: ComponentStatusSchema.nullable(),
});
export type UptimeDay = z.infer<typeof UptimeDaySchema>;

/** `GET /api/status` (public). Never exposes counts, locations or job details. */
export const PlatformStatusDtoSchema = z.object({
	checkedAt: z.string(),
	components: z.array(PlatformComponentDtoSchema),
	/** Oldest first, at most {@link STATUS_HISTORY_DAYS}; absent until history is recorded. */
	history: z.array(UptimeDaySchema).optional(),
	status: ComponentStatusSchema,
});
export type PlatformStatusDto = z.infer<typeof PlatformStatusDtoSchema>;

const STATUS_RANK: Record<ComponentStatus, number> = {
	degraded: 1,
	operational: 0,
	outage: 2,
};

/** The worse of two statuses. */
export function worstStatus(
	a: ComponentStatus,
	b: ComponentStatus
): ComponentStatus {
	return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

function wakeStatus(
	health: HealthReadyDto,
	staleSeconds: number
): ComponentStatus {
	const ages = Object.values(health.wakers);
	if (ages.length === 0) {
		return "operational";
	}
	const stale = ages.filter((age) => age > staleSeconds).length;
	if (stale === 0) {
		return "operational";
	}
	return stale === ages.length ? "outage" : "degraded";
}

/**
 * Public component statuses from a readiness report: `api` is down without
 * Mongo; `provisioning` degrades on a backlog or a stalled loop; `wake`
 * degrades when some wakers are stale and is an outage when all are.
 */
export function platformStatusFromHealth(
	health: HealthReadyDto,
	options: { now?: Date } = {}
): PlatformStatusDto {
	const now = options.now ?? new Date();
	const t = PLATFORM_ALERT_THRESHOLDS;
	const api: ComponentStatus = health.mongo.ok ? "operational" : "outage";
	let provisioning: ComponentStatus = "operational";
	if (!health.mongo.ok) {
		provisioning = "outage";
	} else if (
		// A draining instance reports ok=false by design (it is shutting
		// down, not failing), so only a non-drain failure degrades here.
		!(health.ok || health.draining) ||
		(health.provisioner.oldestQueuedAgeSec ?? 0) > t.provisionerQueuedAgeSeconds
	) {
		provisioning = "degraded";
	}
	const wake = health.mongo.ok
		? wakeStatus(health, t.wakerStaleSeconds)
		: "outage";
	const statuses: Record<PlatformComponentId, ComponentStatus> = {
		api,
		provisioning,
		wake,
	};
	const components = (
		Object.keys(PLATFORM_COMPONENTS) as PlatformComponentId[]
	).map((id) => ({
		id,
		label: PLATFORM_COMPONENTS[id].label,
		status: statuses[id],
	}));
	return {
		checkedAt: now.toISOString(),
		components,
		status: components.reduce<ComponentStatus>(
			(worst, component) => worstStatus(worst, component.status),
			"operational"
		),
	};
}
