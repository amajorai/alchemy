import type { ServerStatus } from "@alchemy/shared/api";
import { getGame } from "@alchemy/shared/games";
import { getPlan, LOCATIONS, type LocationId } from "@alchemy/shared/plans";
import type { PowerState } from "@alchemy/shared/protocol";

export type Tone = "accent" | "default" | "success" | "warning" | "danger";

const STATUS_META: Record<ServerStatus, { label: string; tone: Tone }> = {
	active: { label: "Online", tone: "success" },
	deleted: { label: "Deleted", tone: "default" },
	deleting: { label: "Deleting", tone: "warning" },
	error: { label: "Error", tone: "danger" },
	hibernated: { label: "Hibernated", tone: "default" },
	hibernating: { label: "Hibernating", tone: "warning" },
	installing: { label: "Installing", tone: "accent" },
	pending_payment: { label: "Awaiting payment", tone: "warning" },
	provisioning: { label: "Provisioning", tone: "accent" },
	queued: { label: "Queued", tone: "accent" },
	suspended: { label: "Suspended", tone: "danger" },
	unreachable: { label: "Unreachable", tone: "danger" },
	waking: { label: "Waking", tone: "accent" },
};

const POWER_META: Record<PowerState, { label: string; tone: Tone }> = {
	crashed: { label: "Crashed", tone: "danger" },
	installing: { label: "Installing", tone: "accent" },
	running: { label: "Running", tone: "success" },
	starting: { label: "Starting", tone: "warning" },
	stopped: { label: "Stopped", tone: "default" },
	stopping: { label: "Stopping", tone: "warning" },
};

export function statusMeta(status: ServerStatus) {
	return STATUS_META[status];
}

export function powerMeta(state: PowerState) {
	return POWER_META[state];
}

/** Statuses where the server is changing and the UI should poll more often. */
export function isTransitional(status: ServerStatus): boolean {
	return (
		status === "queued" ||
		status === "provisioning" ||
		status === "installing" ||
		status === "hibernating" ||
		status === "waking" ||
		status === "deleting"
	);
}

export function gameName(gameId: string): string {
	return getGame(gameId)?.name ?? gameId;
}

export function gameShortName(gameId: string): string {
	return getGame(gameId)?.shortName ?? gameId;
}

export function planName(planId: string): string {
	return getPlan(planId)?.name ?? planId;
}

export function locationLabel(location: LocationId): string {
	const entry = LOCATIONS[location];
	return entry ? `${entry.flag} ${entry.city}` : location;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "0 B";
	}
	const exponent = Math.min(
		Math.floor(Math.log(bytes) / Math.log(1024)),
		BYTE_UNITS.length - 1
	);
	const value = bytes / 1024 ** exponent;
	return `${value >= 10 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${BYTE_UNITS[exponent]}`;
}

export function formatUptime(totalSeconds: number): string {
	if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
		return "—";
	}
	const days = Math.floor(totalSeconds / 86_400);
	const hours = Math.floor((totalSeconds % 86_400) / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	if (days > 0) {
		return `${days}d ${hours}h`;
	}
	if (hours > 0) {
		return `${hours}h ${minutes}m`;
	}
	return `${Math.max(minutes, 0)}m ${Math.floor(totalSeconds % 60)}s`;
}

export function formatRelative(iso: string | null): string {
	if (!iso) {
		return "never";
	}
	const diff = Date.now() - new Date(iso).getTime();
	if (!Number.isFinite(diff)) {
		return "unknown";
	}
	const seconds = Math.round(diff / 1000);
	if (seconds < 60) {
		return "just now";
	}
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) {
		return `${minutes}m ago`;
	}
	const hours = Math.round(minutes / 60);
	if (hours < 48) {
		return `${hours}h ago`;
	}
	return `${Math.round(hours / 24)}d ago`;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences
const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007]*\u0007/g;

/** Remove terminal colour/cursor escapes from game console output. */
export function stripAnsi(line: string): string {
	return line.replace(ANSI_PATTERN, "");
}
