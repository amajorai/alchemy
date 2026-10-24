import type { PowerAction } from "@alchemy/shared/api";
import {
	DISK_FULL_PERCENT,
	type DiskLevel,
	type PowerState,
} from "@alchemy/shared/protocol";

// ---------------------------------------------------------------------------
// Power action outcome (v3 U4: toast.promise settles on the real state)
// ---------------------------------------------------------------------------

export type PowerOutcome = "pending" | "succeeded" | "failed";

const TARGET_STATES: Record<PowerAction, ReadonlySet<PowerState>> = {
	kill: new Set(["stopped", "crashed"]),
	restart: new Set(["running"]),
	start: new Set(["running"]),
	stop: new Set(["stopped"]),
};

/** States that mean a start/restart did not come up. */
const START_FAILURES: ReadonlySet<PowerState> = new Set(["crashed"]);

/**
 * How a power action stands once the game reports `state`. A restart first
 * passes through stopping/stopped, so only `running` settles it.
 */
export function powerOutcome(
	action: PowerAction,
	state: PowerState | null
): PowerOutcome {
	if (state === null) {
		return "pending";
	}
	if (TARGET_STATES[action].has(state)) {
		return "succeeded";
	}
	if (
		(action === "start" || action === "restart") &&
		START_FAILURES.has(state)
	) {
		return "failed";
	}
	return "pending";
}

export type VisiblePowerAction = Exclude<PowerAction, "kill">;

/**
 * Buttons that stay visible in the panel header (v3 U3): Restart + Stop
 * while the game is up, Start while it is stopped or crashed, nothing
 * mid-transition. Hibernate and Force kill live in the overflow menu.
 */
export function visiblePowerActions(
	powerState: PowerState | null
): VisiblePowerAction[] {
	switch (powerState) {
		case "running":
		case "starting":
			return ["restart", "stop"];
		case "stopping":
		case "installing":
			return [];
		default:
			return ["start"];
	}
}

/** Force kill is offered while the process is up or stuck in a transition. */
export function canForceKill(powerState: PowerState | null): boolean {
	return (
		powerState === "running" ||
		powerState === "starting" ||
		powerState === "stopping" ||
		powerState === "installing"
	);
}

/** How long a power toast waits for the socket before giving up (first starts download a lot). */
export const POWER_WAIT_TIMEOUT_MS = 5 * 60_000;

export const POWER_PROGRESS_LABELS: Record<PowerAction, string> = {
	kill: "Killing the game process…",
	restart: "Restarting…",
	start: "Starting…",
	stop: "Stopping…",
};

export const POWER_DONE_LABELS: Record<PowerAction, string> = {
	kill: "Game process killed",
	restart: "Server restarted and running",
	start: "Server is running",
	stop: "Server stopped",
};

// ---------------------------------------------------------------------------
// Disk usage (v3 H9 `disk` frame)
// ---------------------------------------------------------------------------

export interface DiskAlert {
	at: string;
	level: DiskLevel | null;
	usedPct: number;
}

export interface DiskBannerView {
	description: string;
	title: string;
	tone: "warning" | "danger";
}

function pct(value: number): string {
	return `${Math.min(100, Math.max(0, Math.round(value)))}%`;
}

/** Banner copy for the latest disk frame; null when there is nothing to show. */
export function diskBannerView(disk: DiskAlert | null): DiskBannerView | null {
	if (!disk || disk.level === null) {
		return null;
	}
	const used = pct(disk.usedPct);
	if (disk.level >= DISK_FULL_PERCENT) {
		return {
			description:
				"Uploads, archive extraction and backups are paused until you free up space. Delete old backups or files, or move to a plan with a larger volume.",
			title: `Disk full (${used} used)`,
			tone: "danger",
		};
	}
	if (disk.level >= 95) {
		return {
			description: `At ${DISK_FULL_PERCENT}% uploads, extraction and backups stop. Delete old backups or files, or move to a larger plan.`,
			title: `Disk almost full (${used} used)`,
			tone: "danger",
		};
	}
	return {
		description:
			"The world and backups share this volume. Consider deleting old backups or moving to a larger plan.",
		title: `Disk ${used} full`,
		tone: "warning",
	};
}
