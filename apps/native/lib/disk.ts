import {
	DISK_FULL_PERCENT,
	type DiskLevel,
	diskLevelFor,
	type Stats,
} from "@alchemy/shared/protocol";

/** Latest `disk` WS frame (v3 H9); `level: null` means usage fell back below every threshold. */
export interface DiskFrame {
	at: string;
	level: DiskLevel | null;
	usedPct: number;
}

export interface DiskAlert {
	level: DiskLevel;
	usedPct: number;
}

const PERCENT = 100;

function roundPct(value: number): number {
	return Math.round(value * 10) / 10;
}

/** Disk alert derived from a stats sample (agents without `disk-events`). */
export function diskAlertFromStats(
	stats: Pick<Stats, "diskTotalBytes" | "diskUsedBytes"> | null
): DiskAlert | null {
	if (!stats || stats.diskTotalBytes <= 0) {
		return null;
	}
	const usedPct = roundPct((stats.diskUsedBytes / stats.diskTotalBytes) * 100);
	const level = diskLevelFor(Math.min(usedPct, PERCENT));
	return level === null ? null : { level, usedPct };
}

/**
 * The disk alert to show. The agent's `disk` frame is authoritative once
 * one arrived (it applies hysteresis); before that, and for older agents
 * that never send it, the latest stats sample is used.
 */
export function resolveDiskAlert(
	frame: DiskFrame | null,
	stats: Pick<Stats, "diskTotalBytes" | "diskUsedBytes"> | null
): DiskAlert | null {
	if (frame) {
		return frame.level === null
			? null
			: { level: frame.level, usedPct: roundPct(frame.usedPct) };
	}
	return diskAlertFromStats(stats);
}

export interface DiskAlertCopy {
	message: string;
	title: string;
	tone: "warning" | "danger";
}

/** Banner text for a disk alert. */
export function diskAlertCopy(alert: DiskAlert): DiskAlertCopy {
	const pct = `${alert.usedPct.toFixed(alert.usedPct % 1 === 0 ? 0 : 1)}%`;
	if (alert.level >= DISK_FULL_PERCENT) {
		return {
			message:
				"Uploads, extracts and backups are paused until you free up space. Delete old backups or files, or move to a bigger plan.",
			title: `Disk full (${pct})`,
			tone: "danger",
		};
	}
	return {
		message: `At ${DISK_FULL_PERCENT}% uploads, extracts and backups stop. Delete old backups or files, or move to a bigger plan.`,
		title: `Disk ${pct} full`,
		tone: alert.level >= 95 ? "danger" : "warning",
	};
}
