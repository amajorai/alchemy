import type { GameServerDto } from "@alchemy/shared/api";

/**
 * Getting-started checklist on Overview (v4 U8): six steps checked off
 * automatically from live data. Progress that cannot be re-derived later
 * (the game ran once, a player joined, the address was copied) and the
 * dismissal are remembered per server in localStorage.
 */

export interface GettingStartedProgress {
	/** The address was copied from the panel. */
	copied: boolean;
	dismissed: boolean;
	/** A player was online at least once. */
	joined: boolean;
	/** The game reached "running" at least once. */
	started: boolean;
}

export const EMPTY_PROGRESS: GettingStartedProgress = {
	copied: false,
	dismissed: false,
	joined: false,
	started: false,
};

export type GettingStartedStepId =
	| "deployed"
	| "started"
	| "address"
	| "joined"
	| "backup"
	| "schedule";

export interface GettingStartedStep {
	description: string;
	done: boolean;
	id: GettingStartedStepId;
	label: string;
}

export interface GettingStartedInput {
	/** Number of backups, null while unknown (not loaded or no permission). */
	backups: number | null;
	playersOnline: number | null;
	progress: GettingStartedProgress;
	/** Number of schedules, null while unknown. */
	schedules: number | null;
	server: Pick<GameServerDto, "status" | "powerState">;
}

const NOT_DEPLOYED = new Set<GameServerDto["status"]>([
	"pending_payment",
	"queued",
	"provisioning",
	"installing",
]);

export function gettingStartedSteps(
	input: GettingStartedInput
): GettingStartedStep[] {
	const { progress, server } = input;
	const deployed = !NOT_DEPLOYED.has(server.status);
	const started = progress.started || server.powerState === "running";
	const joined = progress.joined || (input.playersOnline ?? 0) > 0;
	return [
		{
			description: "Your server and its disk are set up.",
			done: deployed,
			id: "deployed",
			label: "Deploy the server",
		},
		{
			description: "Start the game once so it generates its files.",
			done: started,
			id: "started",
			label: "Start the game",
		},
		{
			description: "Copy the address and share it with your players.",
			done: progress.copied || joined,
			id: "address",
			label: "Copy your address",
		},
		{
			description: "Join from the game client.",
			done: joined,
			id: "joined",
			label: "Welcome your first player",
		},
		{
			description: "Snapshot your world before you change anything big.",
			done: (input.backups ?? 0) > 0,
			id: "backup",
			label: "Make a backup",
		},
		{
			description: "Automate restarts, backups or a nightly hibernate.",
			done: (input.schedules ?? 0) > 0,
			id: "schedule",
			label: "Add a schedule",
		},
	];
}

/** Whether the card should render: not dismissed and something left to do. */
export function showGettingStarted(
	steps: readonly GettingStartedStep[],
	progress: GettingStartedProgress
): boolean {
	return !progress.dismissed && steps.some((step) => !step.done);
}

function storageKey(serverId: string): string {
	return `alchemy:getting-started:${serverId}`;
}

export function parseProgress(raw: string | null): GettingStartedProgress {
	if (!raw) {
		return EMPTY_PROGRESS;
	}
	try {
		const value = JSON.parse(raw) as Partial<Record<string, unknown>>;
		return {
			copied: value.copied === true,
			dismissed: value.dismissed === true,
			joined: value.joined === true,
			started: value.started === true,
		};
	} catch {
		return EMPTY_PROGRESS;
	}
}

export function loadProgress(serverId: string): GettingStartedProgress {
	try {
		return parseProgress(window.localStorage.getItem(storageKey(serverId)));
	} catch {
		return EMPTY_PROGRESS;
	}
}

export function saveProgress(
	serverId: string,
	progress: GettingStartedProgress
): void {
	try {
		window.localStorage.setItem(storageKey(serverId), JSON.stringify(progress));
	} catch {
		// Storage unavailable: progress lasts for this page view.
	}
}

/** Merge newly observed facts; returns the same object when nothing changed. */
export function updateProgress(
	prev: GettingStartedProgress,
	patch: Partial<GettingStartedProgress>
): GettingStartedProgress {
	const next = { ...prev, ...patch };
	const changed = (Object.keys(next) as (keyof GettingStartedProgress)[]).some(
		(key) => next[key] !== prev[key]
	);
	return changed ? next : prev;
}

/** Event the Connect card fires when the address is copied. */
export const ADDRESS_COPIED_EVENT = "alchemy:address-copied";
