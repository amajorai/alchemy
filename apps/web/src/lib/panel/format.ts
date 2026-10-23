const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human-readable byte size (base 1024), e.g. 1536 -> "1.5 KB". */
export function formatBytes(bytes: number, fractionDigits = 1): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "0 B";
	}
	const exponent = Math.min(
		Math.floor(Math.log(bytes) / Math.log(1024)),
		UNITS.length - 1
	);
	const value = bytes / 1024 ** exponent;
	const digits = exponent === 0 ? 0 : fractionDigits;
	return `${Number(value.toFixed(digits))} ${UNITS[exponent]}`;
}

/** Bytes per second, e.g. "1.2 MB/s". */
export function formatRate(bytesPerSecond: number): string {
	return `${formatBytes(Math.max(0, bytesPerSecond))}/s`;
}

export function formatPercent(value: number, fractionDigits = 0): string {
	if (!Number.isFinite(value)) {
		return "0%";
	}
	return `${value.toFixed(fractionDigits)}%`;
}

/** Compact duration, e.g. 3725 -> "1h 2m". */
export function formatDuration(totalSeconds: number): string {
	const seconds = Math.max(0, Math.floor(totalSeconds));
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) {
		return `${days}d ${hours}h`;
	}
	if (hours > 0) {
		return `${hours}h ${minutes}m`;
	}
	if (minutes > 0) {
		return `${minutes}m ${seconds % 60}s`;
	}
	return `${seconds}s`;
}

const DATE_TIME = new Intl.DateTimeFormat("en", {
	dateStyle: "medium",
	timeStyle: "short",
});

/** Formats epoch millis or an ISO string. */
export function formatDateTime(value: number | string | null): string {
	if (value === null) {
		return "—";
	}
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? "—" : DATE_TIME.format(date);
}

/** Relative time for epoch millis or ISO strings ("3 minutes ago"). */
export function formatAgo(value: number | string, now = Date.now()): string {
	const time = new Date(value).getTime();
	if (Number.isNaN(time)) {
		return "—";
	}
	const diff = Math.round((time - now) / 1000);
	const abs = Math.abs(diff);
	const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
	if (abs < 60) {
		return rtf.format(diff, "second");
	}
	if (abs < 3600) {
		return rtf.format(Math.round(diff / 60), "minute");
	}
	if (abs < 86_400) {
		return rtf.format(Math.round(diff / 3600), "hour");
	}
	return rtf.format(Math.round(diff / 86_400), "day");
}

/** Clamp to 0..100. */
export function clampPercent(value: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}
	return Math.min(100, Math.max(0, value));
}

const GIB = 1024 ** 3;

/**
 * Disk total to display for a plan. The local dev driver reports the host's
 * filesystem (hundreds of GB), so anything well past the plan's volume
 * (more than 10% over) is capped at the volume size.
 */
export function displayDiskTotal(
	diskTotalBytes: number,
	volumeGb: number
): number {
	const volumeBytes = volumeGb * GIB;
	return volumeBytes > 0 && diskTotalBytes > volumeBytes * 1.1
		? volumeBytes
		: diskTotalBytes;
}
