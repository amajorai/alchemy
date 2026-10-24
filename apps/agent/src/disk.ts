import { statfs } from "node:fs/promises";
import type { DiskEvent, DiskLevel } from "@alchemy/shared/protocol";
import {
	DISK_FULL_PERCENT,
	DISK_HYSTERESIS_PERCENT,
	DISK_LEVELS,
	diskLevelFor,
} from "@alchemy/shared/protocol";
import { AgentError } from "./errors";
import type { DiskGuard } from "./fs";
import { createLogger } from "./log";

const log = createLogger("disk");

/** One statfs sample of the filesystem holding the data directory. */
export interface DiskUsage {
	/** Bytes available to unprivileged writers (`bavail`). */
	freeBytes: number;
	totalBytes: number;
	/** `(blocks - bfree) * bsize`: what `df` reports as used. */
	usedBytes: number;
	/**
	 * 0-100, one decimal: `used / (used + bavail)`, as `df` Use% reports, so
	 * root-reserved blocks count as unavailable.
	 */
	usedPct: number;
}

const PERCENT_DECIMALS = 10;

/** Usage from a statfs result (numbers or bigints are both accepted). */
export function diskUsageFrom(st: {
	bavail: number | bigint;
	bfree: number | bigint;
	blocks: number | bigint;
	bsize: number | bigint;
}): DiskUsage {
	const bsize = Number(st.bsize);
	const totalBytes = Number(st.blocks) * bsize;
	const usedBytes = Math.max(0, (Number(st.blocks) - Number(st.bfree)) * bsize);
	const freeBytes = Math.max(0, Number(st.bavail) * bsize);
	// Excludes root-reserved blocks (ext4 reserves 5%), like `df` Use%: the
	// game and uploads write unprivileged, so they hit ENOSPC at bavail = 0.
	const usableBytes = usedBytes + freeBytes;
	const usedPct =
		usableBytes > 0
			? Math.min(
					100,
					Math.round((usedBytes / usableBytes) * 100 * PERCENT_DECIMALS) /
						PERCENT_DECIMALS
				)
			: 0;
	return { freeBytes, totalBytes, usedBytes, usedPct };
}

/**
 * Threshold tracking with hysteresis (v3 H9). Crossing a {@link DISK_LEVELS}
 * threshold upward raises the level immediately; a raised level L is only
 * cleared once usage drops below `L - DISK_HYSTERESIS_PERCENT`, falling back
 * to the highest lower level still held (or null). Returns the new level
 * when it changed, otherwise `undefined`.
 */
export function nextDiskLevel(
	current: DiskLevel | null,
	usedPct: number
): DiskLevel | null | undefined {
	const reached = diskLevelFor(usedPct);
	if (reached !== null && (current === null || reached > current)) {
		return reached;
	}
	if (current === null) {
		return;
	}
	let held: DiskLevel | null = null;
	for (const level of DISK_LEVELS) {
		if (level <= current && usedPct >= level - DISK_HYSTERESIS_PERCENT) {
			held = level;
		}
	}
	return held === current ? undefined : held;
}

export interface DiskMonitorOptions {
	/** Directory on the Volume (the data dir). */
	dir: string;
	/** Receives `disk` events on level changes (feature "disk-events"). */
	emit: (event: DiskEvent) => void;
	/** Injected for tests. */
	sample?: (dir: string) => Promise<DiskUsage>;
}

const statfsSample = async (dir: string): Promise<DiskUsage> =>
	diskUsageFrom(await statfs(dir));

/**
 * Cheap disk accounting for the Volume (statfs only, no recursive `du`),
 * `disk` threshold events and the `disk_full` refusal at
 * {@link DISK_FULL_PERCENT}.
 */
export class DiskMonitor implements DiskGuard {
	private readonly options: DiskMonitorOptions;
	private readonly sampleFn: (dir: string) => Promise<DiskUsage>;
	private level: DiskLevel | null = null;
	private last: DiskUsage | null = null;

	constructor(options: DiskMonitorOptions) {
		this.options = options;
		this.sampleFn = options.sample ?? statfsSample;
	}

	/** The most recent sample (null before the first one). */
	get latest(): DiskUsage | null {
		return this.last;
	}

	/** The currently raised threshold, or null. */
	get currentLevel(): DiskLevel | null {
		return this.level;
	}

	/**
	 * Re-emit the currently raised level (after each `welcome`), so a control
	 * plane that restarted or reset its cached state shows the right banner.
	 * Below every threshold nothing is sent: the control plane clears its
	 * state on hello. Returns whether an event was emitted.
	 */
	announce(): boolean {
		if (this.level === null || !this.last) {
			return false;
		}
		this.options.emit({
			event: "disk",
			level: this.level,
			usedPct: this.last.usedPct,
		});
		return true;
	}

	/** Take a sample, emit a `disk` event when the level changed. Never throws. */
	async sample(): Promise<DiskUsage | null> {
		let usage: DiskUsage;
		try {
			usage = await this.sampleFn(this.options.dir);
		} catch (error) {
			log.debug("statfs failed", error);
			return null;
		}
		this.observe(usage);
		return usage;
	}

	private observe(usage: DiskUsage): void {
		this.last = usage;
		const next = nextDiskLevel(this.level, usage.usedPct);
		if (next === undefined) {
			return;
		}
		this.level = next;
		const event: DiskEvent = {
			event: "disk",
			level: next,
			usedPct: usage.usedPct,
		};
		if (next === null) {
			log.info("disk usage back to normal", { usedPct: usage.usedPct });
		} else {
			log.warn("disk usage threshold reached", {
				level: next,
				usedPct: usage.usedPct,
			});
		}
		this.options.emit(event);
	}

	/** Throws `disk_full` when the Volume is at or above {@link DISK_FULL_PERCENT}. */
	async assertNotFull(action: string): Promise<void> {
		const usage = await this.sample();
		if (usage && usage.usedPct >= DISK_FULL_PERCENT) {
			throw new AgentError(
				"disk_full",
				`The disk is ${usage.usedPct}% full; free up space before you ${action}`
			);
		}
	}
}
