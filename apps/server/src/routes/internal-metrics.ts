import { timingSafeEqual } from "node:crypto";

import { GameServer } from "@alchemy/db/models/game-server.model";
import type { HealthReadyDto } from "@alchemy/shared/api";
import {
	METRICS_PATH,
	type MetricFamily,
	PLATFORM_ALERT_KINDS,
	PROMETHEUS_CONTENT_TYPE,
	renderPrometheus,
} from "@alchemy/shared/observability";
import { Hono } from "hono";

import { errorBody } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import {
	httpRequests,
	jobsFinished,
	notificationsFailed,
	wakerAuthPrevious,
	wakeToReady,
} from "../observability/counters";
import {
	type OpenAlert,
	openAlertCounts,
	openPlatformAlerts,
} from "../services/platform-watchdog";
import type { AppDeps } from "../types";
import { readiness } from "./health";

const log = createLogger("routes.metrics");

const BEARER = /^Bearer\s+(\S+)$/i;

/** Constant-time comparison of the presented bearer with METRICS_TOKEN. */
export function metricsTokenMatches(
	header: string | undefined,
	token: string
): boolean {
	const presented = BEARER.exec(header ?? "")?.[1] ?? "";
	const a = Buffer.from(presented);
	const b = Buffer.from(token);
	// Compare equal-length buffers so the timing never depends on the token.
	const padded = Buffer.alloc(b.length);
	a.copy(padded, 0, 0, Math.min(a.length, b.length));
	return timingSafeEqual(padded, b) && a.length === b.length;
}

/** Inputs of one scrape (the readiness report plus a few counts). */
export interface MetricsSnapshot {
	alerts: readonly OpenAlert[];
	capacity: { ratio: number | null; resource: string }[];
	health: HealthReadyDto;
	now: Date;
	serversByStatus: Record<string, number>;
}

/** The Prometheus families of a scrape (pure; counters are in-process). */
export function metricFamilies(snapshot: MetricsSnapshot): MetricFamily[] {
	const { alerts, capacity, health, now, serversByStatus } = snapshot;
	const backupAt = health.state.lastBackupAt;
	const alertCounts = openAlertCounts(alerts);
	return [
		{
			name: "alchemy_agents_connected",
			samples: [{ value: health.agents.connected }],
		},
		{
			name: "alchemy_agents_unreachable",
			samples: [{ value: health.agents.unreachable }],
		},
		{
			name: "alchemy_capacity_ratio",
			samples: capacity
				.filter((entry) => entry.ratio !== null)
				.map((entry) => ({
					labels: { resource: entry.resource },
					value: entry.ratio ?? 0,
				})),
		},
		{ name: "alchemy_http_requests_total", samples: httpRequests.samples() },
		{
			name: "alchemy_notifications_failed_total",
			samples: notificationsFailed.samples(),
		},
		{
			name: "alchemy_platform_alerts_open",
			samples: PLATFORM_ALERT_KINDS.map((kind) => ({
				labels: { kind },
				value: alertCounts.get(kind) ?? 0,
			})),
		},
		{
			name: "alchemy_provisioner_jobs",
			samples: [
				{ labels: { status: "queued" }, value: health.provisioner.queued },
				{ labels: { status: "running" }, value: health.provisioner.running },
			],
		},
		{
			name: "alchemy_provisioner_jobs_finished_total",
			samples: jobsFinished.samples(),
		},
		{
			name: "alchemy_provisioner_oldest_queued_seconds",
			samples: [{ value: health.provisioner.oldestQueuedAgeSec ?? 0 }],
		},
		{
			name: "alchemy_servers",
			samples: Object.entries(serversByStatus)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([status, value]) => ({ labels: { status }, value })),
		},
		{
			name: "alchemy_state_backup_age_seconds",
			samples: [
				{
					value: backupAt
						? Math.max(
								0,
								Math.round(
									(now.getTime() - new Date(backupAt).getTime()) / 1000
								)
							)
						: -1,
				},
			],
		},
		{
			name: "alchemy_usage_pending_1h",
			samples: [{ value: health.usage.pendingOlderThan1h }],
		},
		{ name: "alchemy_wake_to_ready_seconds", samples: wakeToReady.samples() },
		{
			name: "alchemy_waker_auth_previous_total",
			samples: wakerAuthPrevious.samples(),
		},
		{
			name: "alchemy_waker_last_poll_seconds",
			samples: Object.entries(health.wakers)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([location, value]) => ({ labels: { location }, value })),
		},
	];
}

async function countServersByStatus(): Promise<Record<string, number>> {
	const rows = await GameServer.aggregate<{ _id: string; count: number }>([
		{ $match: { status: { $ne: "deleted" } } },
		{ $group: { _id: "$status", count: { $sum: 1 } } },
	]).exec();
	return Object.fromEntries(rows.map((row) => [row._id, row.count]));
}

async function capacityRatios(
	deps: Pick<AppDeps, "capacity" | "config">
): Promise<MetricsSnapshot["capacity"]> {
	if (Object.keys(deps.config.hetznerLimits).length === 0) {
		return [];
	}
	try {
		const gauge = await deps.capacity.gauge();
		return gauge.resources.map((entry) => ({
			ratio: entry.ratio,
			resource: entry.resource,
		}));
	} catch (error) {
		log.warn("capacity gauge unavailable for metrics", {
			error: errorMessage(error),
		});
		return [];
	}
}

/**
 * `GET /internal/metrics` (v6 OBS-2/L13): Prometheus text format, only
 * with `Authorization: Bearer <METRICS_TOKEN>` (checked here even though
 * Caddy also requires a bearer). Without METRICS_TOKEN the route answers
 * 404 like any unknown path.
 */
export function createInternalMetricsRoutes(
	deps: Pick<AppDeps, "capacity" | "config" | "hub" | "runtime" | "scheduler">
) {
	const app = new Hono();
	app.get(METRICS_PATH, async (c) => {
		const token = deps.config.metricsToken;
		if (!token) {
			return c.json(
				errorBody("not_found", `No route for GET ${METRICS_PATH}`),
				404
			);
		}
		if (!metricsTokenMatches(c.req.header("authorization"), token)) {
			c.header("WWW-Authenticate", 'Bearer realm="metrics"');
			return c.json(errorBody("unauthorized", "Invalid metrics token"), 401);
		}
		const now = new Date();
		const health = await readiness(deps, now);
		const [servers, alerts, capacity] = health.mongo.ok
			? await Promise.all([
					countServersByStatus().catch(() => ({})),
					openPlatformAlerts().catch(() => []),
					capacityRatios(deps),
				])
			: [{}, [], []];
		const body = renderPrometheus(
			metricFamilies({
				alerts,
				capacity,
				health,
				now,
				serversByStatus: servers,
			})
		);
		c.header("Cache-Control", "no-store");
		c.header("Content-Type", PROMETHEUS_CONTENT_TYPE);
		return c.body(body);
	});
	return app;
}
