import type { GameServerDto, ServerStatus } from "@alchemy/shared/api";
import type { GameId } from "@alchemy/shared/games";
import type { PowerState } from "@alchemy/shared/protocol";

export type Tone = "green" | "yellow" | "red" | "blue" | "gray";

/** Short game labels (kept local so the popup does not bundle zod). */
const GAME_LABELS: Record<GameId, string> = {
	cs2: "CS2",
	"minecraft-bedrock": "Bedrock",
	"minecraft-java": "Minecraft",
	tf2: "TF2",
};

const STATUS: Record<ServerStatus, { label: string; tone: Tone }> = {
	active: { label: "Online", tone: "green" },
	deleted: { label: "Deleted", tone: "gray" },
	deleting: { label: "Deleting", tone: "yellow" },
	error: { label: "Error", tone: "red" },
	hibernated: { label: "Hibernated", tone: "gray" },
	hibernating: { label: "Hibernating", tone: "yellow" },
	installing: { label: "Installing", tone: "blue" },
	pending_payment: { label: "Awaiting payment", tone: "yellow" },
	provisioning: { label: "Provisioning", tone: "blue" },
	queued: { label: "Queued", tone: "blue" },
	suspended: { label: "Suspended", tone: "red" },
	unreachable: { label: "Unreachable", tone: "red" },
	waking: { label: "Waking", tone: "blue" },
};

const POWER: Record<PowerState, { label: string; tone: Tone }> = {
	crashed: { label: "Crashed", tone: "red" },
	installing: { label: "Installing", tone: "blue" },
	running: { label: "Running", tone: "green" },
	starting: { label: "Starting", tone: "yellow" },
	stopped: { label: "Stopped", tone: "gray" },
	stopping: { label: "Stopping", tone: "yellow" },
};

export function gameLabel(gameId: GameId): string {
	return GAME_LABELS[gameId] ?? gameId;
}

/** Badge for a server: the power state while online, otherwise the lifecycle status. */
export function serverBadge(server: GameServerDto): {
	label: string;
	tone: Tone;
} {
	if (server.status === "active") {
		if (!server.agentConnected) {
			return { label: "Agent offline", tone: "red" };
		}
		if (server.powerState) {
			return POWER[server.powerState];
		}
	}
	return STATUS[server.status];
}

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

/**
 * Remaining hours below which the trial chip turns yellow. Mirrors
 * `TRIAL_LOW_HOURS_THRESHOLD` in `@alchemy/shared/plans` (kept local so the
 * popup does not bundle zod; a test checks they match).
 */
export const TRIAL_LOW_HOURS = 2;

/** "12 h", "1.5 h", "45 min", "0 h" (rounded down). */
export function formatHoursShort(hours: number): string {
	if (!Number.isFinite(hours) || hours <= 0) {
		return "0 h";
	}
	if (hours < 1) {
		return `${Math.max(1, Math.floor(hours * 60))} min`;
	}
	const whole = Math.floor(hours * 10) / 10;
	return `${Number.isInteger(whole) ? whole : whole.toFixed(1)} h`;
}

/**
 * Chip for free-trial servers (v4 F10): hours left, yellow when low, red when
 * used up or the server is scheduled for deletion. Null for paid servers and
 * DTOs from older APIs (no `trial`). Validated by hand: `trial` may be
 * anything an older or newer API sends.
 */
export function trialBadge(
	server: Pick<GameServerDto, "trial">
): { label: string; title: string; tone: Tone } | null {
	const trial: unknown = server.trial;
	if (typeof trial !== "object" || trial === null) {
		return null;
	}
	const { deletionScheduledAt, freeHoursRemaining } = trial as {
		deletionScheduledAt?: unknown;
		freeHoursRemaining?: unknown;
	};
	if (typeof freeHoursRemaining !== "number") {
		return null;
	}
	if (typeof deletionScheduledAt === "string" && deletionScheduledAt) {
		return {
			label: "Free · deletion scheduled",
			title: "Unused free server: start it or upgrade to keep it",
			tone: "red",
		};
	}
	if (freeHoursRemaining <= 0) {
		return {
			label: "Free · 0 h left",
			title: "Free hours used up: upgrade in the panel to wake",
			tone: "red",
		};
	}
	const left = formatHoursShort(freeHoursRemaining);
	return {
		label: `Free · ${left} left`,
		title: `Free trial: ${left} of running time left`,
		tone: freeHoursRemaining < TRIAL_LOW_HOURS ? "yellow" : "gray",
	};
}

/** Card footer while asleep: "Wakes on join" when a join wakes the server (v4 U10). */
export function sleepFooter(
	server: Pick<GameServerDto, "status">,
	wakesOnJoin: boolean
): string | null {
	return server.status === "hibernated" && wakesOnJoin ? "Wakes on join" : null;
}

// ---------------------------------------------------------------------------
// v5 (all fields optional: DTOs from older APIs render as before)
// ---------------------------------------------------------------------------

/**
 * Request header and value announcing the plan ids this build parses
 * (`CLIENT_CAPABILITIES_HEADER` / `formatClientCapabilities()` in
 * `@alchemy/shared/api`; kept local so the popup does not bundle zod, a
 * test checks they match).
 */
export const CAPABILITIES_HEADER = "X-Alchemy-Client-Capabilities";
export const CAPABILITIES_VALUE = "plans-v5";

/**
 * Hetzner network zone per location (`LOCATIONS[].networkZone` in
 * `@alchemy/shared/plans`; kept local, a test checks they match). One
 * waker serves every location of its zone (v5 H5).
 */
export const LOCATION_ZONES: Readonly<Record<string, string>> = {
	ash: "us-east",
	fsn1: "eu-central",
	hel1: "eu-central",
	hil: "us-west",
	nbg1: "eu-central",
	sin: "ap-southeast",
};

/** Whether a waker serves `location` (same location or same network zone). */
export function wakerServes(
	location: string,
	wakerLocations: readonly string[] | undefined
): boolean {
	if (!wakerLocations) {
		return false;
	}
	if (wakerLocations.includes(location)) {
		return true;
	}
	const zone = LOCATION_ZONES[location];
	return (
		zone !== undefined &&
		wakerLocations.some((candidate) => LOCATION_ZONES[candidate] === zone)
	);
}

/** Absent `staticIp` = a pre-v5 server, which always had a Floating IP. */
export function hasStaticIp(server: { staticIp?: unknown }): boolean {
	return server.staticIp !== false;
}

/** Note under the address of a server without the Static IP add-on (v5 B2). */
export function addressNote(server: { staticIp?: unknown }): string | null {
	return hasStaticIp(server)
		? null
		: "Address may change when the server wakes";
}

/**
 * Whether the server's Minecraft EULA still has to be accepted (v5 B7,
 * `eula.required`). Validated by hand: `eula` may be anything an older or
 * newer API sends.
 */
export function eulaPending(server: { eula?: unknown }): boolean {
	const { eula } = server;
	return (
		typeof eula === "object" &&
		eula !== null &&
		(eula as { required?: unknown }).required === true
	);
}
