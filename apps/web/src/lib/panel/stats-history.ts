import type { Stats } from "@alchemy/shared/protocol";

/** Number of points kept for the live charts (~1 per stats frame). */
export const STATS_HISTORY_LIMIT = 60;

export interface StatsPoint {
	/** CPU usage, 0-100 * vcpu. */
	cpuPercent: number;
	memoryBytes: number;
	memoryPercent: number;
	/** Bytes/second received since the previous sample. */
	netRxRate: number;
	/** Bytes/second sent since the previous sample. */
	netTxRate: number;
	players: number | null;
	timestamp: number;
}

function rate(current: number, previous: number, seconds: number): number {
	if (seconds <= 0 || current < previous) {
		// Counter reset (container restart) or out-of-order sample.
		return 0;
	}
	return (current - previous) / seconds;
}

/**
 * Append a stats sample to the history, deriving network rates from the
 * cumulative byte counters. Duplicate/out-of-order timestamps are ignored.
 */
export function appendStats(
	history: StatsPoint[],
	stats: Stats,
	previous: Stats | null,
	limit = STATS_HISTORY_LIMIT
): StatsPoint[] {
	const last = history.at(-1);
	if (last && stats.timestamp <= last.timestamp) {
		return history;
	}
	const seconds = previous ? (stats.timestamp - previous.timestamp) / 1000 : 0;
	const point: StatsPoint = {
		cpuPercent: stats.cpuPercent,
		memoryBytes: stats.memoryBytes,
		memoryPercent:
			stats.memoryLimitBytes > 0
				? (stats.memoryBytes / stats.memoryLimitBytes) * 100
				: 0,
		netRxRate: previous
			? rate(stats.netRxBytes, previous.netRxBytes, seconds)
			: 0,
		netTxRate: previous
			? rate(stats.netTxBytes, previous.netTxBytes, seconds)
			: 0,
		players: stats.players?.online ?? null,
		timestamp: stats.timestamp,
	};
	const next = [...history, point];
	return next.length > limit ? next.slice(next.length - limit) : next;
}
