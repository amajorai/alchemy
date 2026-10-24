import { toObjectId } from "@alchemy/db/ids";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import {
	acquirePlatformLock,
	releasePlatformLock,
} from "@alchemy/db/models/platform-lock.model";
import { Schedule } from "@alchemy/db/models/schedule.model";
import {
	METRICS_MAX_RETENTION_DAYS,
	ServerMetric,
	type ServerMetricFields,
} from "@alchemy/db/models/server-metric.model";
import { GAMES } from "@alchemy/shared/games";
import {
	MEMORY_PRESSURE_MIN_MINUTES,
	METRICS_CACHE_TTL_MS,
	METRICS_RANGES,
	METRICS_SAMPLE_INTERVAL_MS,
	type MetricPoint,
	type MetricSeries,
	type MetricsInsights,
	type MetricsRange,
	type MetricsResponse,
	memoryPressureMinutes,
	QUIET_WINDOW_MIN_DAYS,
	suggestQuietWindow,
} from "@alchemy/shared/metrics";
import {
	PLAN_LIST,
	PLANS,
	type PlanId,
	planAvailableIn,
	planSupportsGame,
	serverLimits,
} from "@alchemy/shared/plans";
import type { Stats } from "@alchemy/shared/protocol";
import type { Types } from "mongoose";

import { createLogger, errorMessage } from "../lib/logger";
import { LruCache } from "../lib/lru-cache";
import { logActivity } from "./activity";

const log = createLogger("metrics");

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const CACHE_ENTRIES = 2000;
const ALERT_CHECK_MS = HOUR_MS;
const TRIM_LOCK = "metrics-trim";
const TRIM_LEASE_MS = HOUR_MS;

interface MinuteBucket {
	count: number;
	cpuMax: number;
	cpuSum: number;
	diskTotalBytes: number;
	diskUsedBytes: number;
	memoryLimitBytes: number;
	memoryMax: number;
	memorySum: number;
	minute: number;
	netRxFirst: number;
	netRxLast: number;
	netTxFirst: number;
	netTxLast: number;
	playersMax: number | null;
}

/** Counter delta within a minute (a reset / restart counts from zero). */
function counterDelta(first: number, last: number): number {
	return last >= first ? last - first : last;
}

function toSample(serverId: string, bucket: MinuteBucket): ServerMetricFields {
	return {
		at: new Date(bucket.minute),
		cpuAvg: bucket.cpuSum / bucket.count,
		cpuMax: bucket.cpuMax,
		diskTotalBytes: bucket.diskTotalBytes,
		diskUsedBytes: bucket.diskUsedBytes,
		memoryAvgBytes: bucket.memorySum / bucket.count,
		memoryLimitBytes: bucket.memoryLimitBytes,
		memoryMaxBytes: bucket.memoryMax,
		netRxBytes: counterDelta(bucket.netRxFirst, bucket.netRxLast),
		netTxBytes: counterDelta(bucket.netTxFirst, bucket.netTxLast),
		playersMax: bucket.playersMax,
		serverId: toObjectId(serverId),
	};
}

/** `$dateTrunc` arguments of a bucket size. */
function truncSpec(bucketSeconds: number): { binSize: number; unit: string } {
	return bucketSeconds % 3600 === 0
		? { binSize: bucketSeconds / 3600, unit: "hour" }
		: { binSize: bucketSeconds / 60, unit: "minute" };
}

/**
 * Every bucket start (epoch ms) of `[from, to]` for `bucketSeconds`, aligned
 * like `$dateTrunc` (bucket sizes divide a day, so epoch alignment matches
 * its 2000-01-01 reference). Lets the series cover the whole range, with
 * empty buckets as gaps instead of stretching the samples that exist.
 */
export function bucketStarts(
	from: Date,
	to: Date,
	bucketSeconds: number
): number[] {
	const size = bucketSeconds * 1000;
	const starts: number[] = [];
	for (
		let start = Math.floor(from.getTime() / size) * size;
		start <= to.getTime();
		start += size
	) {
		starts.push(start);
	}
	return starts;
}

/** The next plan with more memory that runs the game in the location; null when none. */
export function upgradePlanFor(
	server: Pick<GameServerDoc, "gameId" | "location" | "planId">
): PlanId | null {
	const current = PLANS[server.planId];
	const game = GAMES[server.gameId];
	if (!(current && game)) {
		return null;
	}
	const next = PLAN_LIST.find(
		(plan) =>
			plan.memoryMb > current.memoryMb &&
			planSupportsGame(plan, game) &&
			planAvailableIn(plan, server.location)
	);
	return next?.id ?? null;
}

/** Hour of day (0-23) of `date` in `timezone` (UTC when unknown). */
export function localHour(date: Date, timezone: string): number {
	try {
		return (
			Number(
				new Intl.DateTimeFormat("en-US", {
					hour: "numeric",
					hourCycle: "h23",
					timeZone: timezone,
				}).format(date)
			) % 24
		);
	} catch {
		return date.getUTCHours();
	}
}

interface Aggregated {
	_id: Date;
	cpuAvg: number;
	cpuMax: number;
	diskAvg: number;
	diskMax: number;
	memoryAvg: number;
	memoryMax: number;
	netRxMax: number;
	netRxSum: number;
	netTxMax: number;
	netTxSum: number;
	playersAvg: number | null;
	playersMax: number | null;
	samples: number;
}

/**
 * Metrics history (v4 F11): folds `stats` events into one sample per
 * server and minute (flushed each minute), answers range queries with
 * `$dateTrunc` buckets, computes the upgrade / hibernate-schedule insights
 * and raises `metrics.memory_high` at most once a day.
 */
export class MetricsService {
	private readonly buckets = new Map<string, MinuteBucket>();
	private readonly pending: ServerMetricFields[] = [];
	private readonly cache = new LruCache<MetricsResponse>(CACHE_ENTRIES);
	private readonly pressured = new Set<string>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private lastAlertCheck = 0;
	private lastTrimDay = "";
	readonly instanceId =
		`metrics:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
	lastTickAt: Date | null = null;

	get intervalMs(): number {
		return METRICS_SAMPLE_INTERVAL_MS;
	}

	/** Fold one `stats` event into the server's current minute. */
	record(serverId: string, stats: Stats, now = Date.now()): void {
		const minute =
			Math.floor(now / METRICS_SAMPLE_INTERVAL_MS) * METRICS_SAMPLE_INTERVAL_MS;
		const current = this.buckets.get(serverId);
		if (current && current.minute !== minute) {
			this.pending.push(toSample(serverId, current));
			this.buckets.delete(serverId);
		}
		const bucket = this.buckets.get(serverId) ?? {
			count: 0,
			cpuMax: 0,
			cpuSum: 0,
			diskTotalBytes: 0,
			diskUsedBytes: 0,
			memoryLimitBytes: 0,
			memoryMax: 0,
			memorySum: 0,
			minute,
			netRxFirst: stats.netRxBytes,
			netRxLast: stats.netRxBytes,
			netTxFirst: stats.netTxBytes,
			netTxLast: stats.netTxBytes,
			playersMax: null,
		};
		bucket.count += 1;
		bucket.cpuSum += stats.cpuPercent;
		bucket.cpuMax = Math.max(bucket.cpuMax, stats.cpuPercent);
		bucket.memorySum += stats.memoryBytes;
		bucket.memoryMax = Math.max(bucket.memoryMax, stats.memoryBytes);
		bucket.memoryLimitBytes = stats.memoryLimitBytes;
		bucket.diskUsedBytes = stats.diskUsedBytes;
		bucket.diskTotalBytes = stats.diskTotalBytes;
		bucket.netRxLast = stats.netRxBytes;
		bucket.netTxLast = stats.netTxBytes;
		if (stats.players) {
			bucket.playersMax = Math.max(
				bucket.playersMax ?? 0,
				stats.players.online
			);
		}
		this.buckets.set(serverId, bucket);
		if (
			stats.memoryLimitBytes > 0 &&
			stats.memoryBytes / stats.memoryLimitBytes > 0.9
		) {
			this.pressured.add(serverId);
		}
	}

	/** Write every finished minute (all minutes with `all`, e.g. on shutdown). */
	async flush(now = Date.now(), all = false): Promise<number> {
		const minute =
			Math.floor(now / METRICS_SAMPLE_INTERVAL_MS) * METRICS_SAMPLE_INTERVAL_MS;
		for (const [serverId, bucket] of [...this.buckets]) {
			if (all || bucket.minute < minute) {
				this.pending.push(toSample(serverId, bucket));
				this.buckets.delete(serverId);
			}
		}
		const batch = this.pending.splice(0);
		if (batch.length === 0) {
			return 0;
		}
		try {
			await ServerMetric.insertMany(batch, { ordered: false });
		} catch (error) {
			log.warn("metrics flush failed", {
				error: errorMessage(error),
				samples: batch.length,
			});
		}
		return batch.length;
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.warn("metrics tick failed", { error: errorMessage(error) })
			);
		}, METRICS_SAMPLE_INTERVAL_MS);
		this.timer.unref?.();
	}

	async stop(): Promise<void> {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		await this.flush(Date.now(), true);
	}

	async tick(now = new Date()): Promise<void> {
		await this.flush(now.getTime());
		if (now.getTime() - this.lastAlertCheck >= ALERT_CHECK_MS) {
			this.lastAlertCheck = now.getTime();
			await this.checkMemoryAlerts(now);
		}
		const day = now.toISOString().slice(0, 10);
		if (this.lastTrimDay !== day) {
			this.lastTrimDay = day;
			await this.trim(now);
		}
		this.lastTickAt = new Date();
	}

	/** `GET /metrics` (cached per server, range and series). */
	async query(
		server: GameServerDoc,
		range: MetricsRange,
		series: readonly MetricSeries[],
		now = new Date()
	): Promise<MetricsResponse> {
		const serverId = server._id.toString();
		const key = `${serverId}|${range}|${[...series].sort().join(",")}`;
		const cached = this.cache.get(key);
		if (cached) {
			return cached;
		}
		const spec = METRICS_RANGES[range];
		const from = new Date(now.getTime() - spec.durationMs);
		const { binSize, unit } = truncSpec(spec.bucketSeconds);
		const rows = await ServerMetric.aggregate<Aggregated>([
			{ $match: { at: { $gte: from, $lte: now }, serverId: server._id } },
			{
				$group: {
					_id: { $dateTrunc: { binSize, date: "$at", unit } },
					cpuAvg: { $avg: "$cpuAvg" },
					cpuMax: { $max: "$cpuMax" },
					diskAvg: { $avg: "$diskUsedBytes" },
					diskMax: { $max: "$diskUsedBytes" },
					memoryAvg: { $avg: "$memoryAvgBytes" },
					memoryMax: { $max: "$memoryMaxBytes" },
					netRxMax: { $max: "$netRxBytes" },
					netRxSum: { $sum: "$netRxBytes" },
					netTxMax: { $max: "$netTxBytes" },
					netTxSum: { $sum: "$netTxBytes" },
					playersAvg: { $avg: "$playersMax" },
					playersMax: { $max: "$playersMax" },
					samples: { $sum: 1 },
				},
			},
			{ $sort: { _id: 1 } },
		]).exec();
		const latest = await ServerMetric.findOne({ serverId: server._id })
			.sort({ at: -1 })
			.lean()
			.exec();
		const byStart = new Map(
			rows.map((row) => [new Date(row._id).getTime(), row] as const)
		);
		const starts = bucketStarts(from, now, spec.bucketSeconds);
		const out: MetricsResponse["series"] = {};
		for (const name of series) {
			out[name] = starts.map((start) => {
				const row = byStart.get(start);
				return row
					? pointOf(name, row)
					: { avg: null, max: null, t: new Date(start).toISOString() };
			});
		}
		const plan = PLANS[server.planId];
		const response: MetricsResponse = {
			bucketSeconds: spec.bucketSeconds,
			from: from.toISOString(),
			insights: await this.insights(server, now),
			limits: {
				diskTotalBytes: latest?.diskTotalBytes || null,
				memoryLimitBytes: latest?.memoryLimitBytes || null,
				vcpu: plan?.vcpu ?? 0,
			},
			range,
			sampleCount: rows.reduce((sum, row) => sum + row.samples, 0),
			series: out,
			to: now.toISOString(),
		};
		this.cache.set(key, response, METRICS_CACHE_TTL_MS);
		return response;
	}

	/** Upgrade and hibernate-schedule suggestions (see `@alchemy/shared/metrics`). */
	async insights(
		server: GameServerDoc,
		now = new Date()
	): Promise<MetricsInsights> {
		const dayAgo = new Date(now.getTime() - DAY_MS);
		const recent = await ServerMetric.find({
			at: { $gte: dayAgo },
			serverId: server._id,
		})
			.select({ memoryAvgBytes: 1, memoryLimitBytes: 1 })
			.lean()
			.exec();
		const minutesAbove = memoryPressureMinutes(recent);
		const suggestedPlanId =
			minutesAbove >= MEMORY_PRESSURE_MIN_MINUTES
				? upgradePlanFor(server)
				: null;
		return {
			hibernateSchedule: await this.quietWindow(server, now),
			upgrade: suggestedPlanId ? { minutesAbove, suggestedPlanId } : null,
		};
	}

	private async quietWindow(
		server: GameServerDoc,
		now: Date
	): Promise<MetricsInsights["hibernateSchedule"]> {
		const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
		const samples = await ServerMetric.find({
			at: { $gte: weekAgo },
			playersMax: { $ne: null },
			serverId: server._id,
		})
			.select({ at: 1, playersMax: 1 })
			.lean()
			.exec();
		const days = new Set(
			samples.map((s) => new Date(s.at).toISOString().slice(0, 10))
		);
		if (days.size < QUIET_WINDOW_MIN_DAYS) {
			return null;
		}
		const schedule = await Schedule.findOne({ serverId: server._id })
			.sort({ createdAt: -1 })
			.select({ timezone: 1 })
			.lean()
			.exec();
		const timezone = schedule?.timezone || "UTC";
		const hourly = new Array<number>(24).fill(0);
		const seen = new Array<boolean>(24).fill(false);
		for (const sample of samples) {
			const hour = localHour(new Date(sample.at), timezone);
			seen[hour] = true;
			hourly[hour] = Math.max(hourly[hour] ?? 0, sample.playersMax ?? 0);
		}
		// Hours never observed (server asleep) count as quiet.
		const window = suggestQuietWindow(hourly);
		return window && seen.some(Boolean) ? { ...window, timezone } : null;
	}

	/** `metrics.memory_high` for servers under memory pressure (once a day each). */
	async checkMemoryAlerts(now = new Date()): Promise<number> {
		const candidates = [...this.pressured];
		this.pressured.clear();
		let raised = 0;
		for (const serverId of candidates) {
			try {
				const recent = await ActivityLog.exists({
					createdAt: { $gte: new Date(now.getTime() - DAY_MS) },
					serverId: toObjectId(serverId),
					type: "metrics.memory_high",
				}).exec();
				if (recent) {
					continue;
				}
				const server = await GameServer.findById(serverId).exec();
				if (!server) {
					continue;
				}
				const { upgrade } = await this.insights(server, now);
				if (!upgrade) {
					continue;
				}
				const plan = PLANS[upgrade.suggestedPlanId];
				await logActivity({
					message: `Memory stayed above 90% for ${Math.round(upgrade.minutesAbove / 60)} hours in the last day. The ${plan?.name ?? upgrade.suggestedPlanId} plan has more memory.`,
					metadata: upgrade,
					serverId,
					type: "metrics.memory_high",
				});
				raised += 1;
			} catch (error) {
				log.warn("memory alert check failed", {
					error: errorMessage(error),
					serverId,
				});
			}
		}
		return raised;
	}

	/** Drop samples older than each plan's retention (the collection TTL covers the max). */
	async trim(now = new Date()): Promise<number> {
		if (
			!(await acquirePlatformLock(
				TRIM_LOCK,
				this.instanceId,
				TRIM_LEASE_MS,
				now
			))
		) {
			return 0;
		}
		let removed = 0;
		try {
			const groups = new Map<number, Types.ObjectId[]>();
			const servers = await GameServer.find({ status: { $ne: "deleted" } })
				.select({ _id: 1, planId: 1, trial: 1 })
				.lean()
				.exec();
			for (const server of servers) {
				const plan = PLANS[server.planId];
				if (!plan) {
					continue;
				}
				const days = serverLimits(
					plan,
					Boolean(server.trial?.active)
				).metricsRetentionDays;
				if (days < METRICS_MAX_RETENTION_DAYS) {
					groups.set(days, [...(groups.get(days) ?? []), server._id]);
				}
			}
			for (const [days, ids] of groups) {
				const result = await ServerMetric.deleteMany({
					at: { $lt: new Date(now.getTime() - days * DAY_MS) },
					serverId: { $in: ids },
				}).exec();
				removed += result.deletedCount;
			}
			const deleted = await GameServer.find({ status: "deleted" })
				.select({ _id: 1 })
				.lean()
				.exec();
			if (deleted.length > 0) {
				const result = await ServerMetric.deleteMany({
					serverId: { $in: deleted.map((server) => server._id) },
				}).exec();
				removed += result.deletedCount;
			}
		} finally {
			await releasePlatformLock(TRIM_LOCK, this.instanceId).catch(
				() => undefined
			);
		}
		return removed;
	}
}

function pointOf(name: MetricSeries, row: Aggregated): MetricPoint {
	const t = new Date(row._id).toISOString();
	switch (name) {
		case "cpu":
			return { avg: row.cpuAvg, max: row.cpuMax, t };
		case "memory":
			return { avg: row.memoryAvg, max: row.memoryMax, t };
		case "players":
			return { avg: row.playersAvg ?? null, max: row.playersMax ?? null, t };
		case "disk":
			return { avg: row.diskAvg, max: row.diskMax, t };
		case "netRx":
			return { avg: row.netRxSum, max: row.netRxMax, t };
		case "netTx":
			return { avg: row.netTxSum, max: row.netTxMax, t };
		default:
			return { avg: null, max: null, t };
	}
}
