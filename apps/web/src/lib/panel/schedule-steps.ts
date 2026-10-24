import {
	MAX_BACKUP_KEEP_LAST,
	MIN_BACKUP_KEEP_LAST,
	type ScheduleDto,
	type ScheduleRunStatus,
	type ScheduleStep,
	type ScheduleStepType,
	type SchedulesResponse,
} from "@alchemy/shared/schedules";

/** Step types in the order the "Add step" menu offers them. */
export const STEP_TYPES: readonly {
	description: string;
	label: string;
	type: ScheduleStepType;
}[] = [
	{
		description: "Start, stop or restart the game",
		label: "Power",
		type: "power",
	},
	{
		description: "Send a console command",
		label: "Command",
		type: "command",
	},
	{
		description: "Create a backup and wait for it",
		label: "Backup",
		type: "backup",
	},
	{
		description: "Pause before the next step",
		label: "Wait",
		type: "wait",
	},
	{
		description: "Destroy the VM and keep the volume",
		label: "Hibernate",
		type: "hibernate",
	},
	{
		description: "Recreate the VM from its volume",
		label: "Wake",
		type: "wake",
	},
];

export const DEFAULT_BACKUP_TEMPLATE = "Scheduled {date} {time}";

/** A fresh step of the given type with sensible defaults. */
export function defaultStep(type: ScheduleStepType): ScheduleStep {
	switch (type) {
		case "power":
			return { action: "restart", type };
		case "command":
			return { command: "say Server restarting in 1 minute", type };
		case "backup":
			return { nameTemplate: DEFAULT_BACKUP_TEMPLATE, type };
		case "wait":
			return { seconds: 60, type };
		case "hibernate":
			return { type };
		case "wake":
			return { type };
		default:
			throw new Error(`Unknown step type ${String(type)}`);
	}
}

function formatSeconds(seconds: number): string {
	if (seconds % 60 === 0) {
		const minutes = seconds / 60;
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** One-line summary of a step ("Restart the server", "Wait 5 minutes"). */
export function stepSummary(step: ScheduleStep): string {
	switch (step.type) {
		case "power":
			return `${step.action[0]?.toUpperCase()}${step.action.slice(1)} the game`;
		case "command":
			return `Run \`${step.command}\``;
		case "backup": {
			const keep =
				step.keepLast === undefined ? "" : `, keep the last ${step.keepLast}`;
			const offsite = step.offsite ? " (+ offsite)" : "";
			return `Back up as "${step.nameTemplate}"${keep}${offsite}`;
		}
		case "wait":
			return `Wait ${formatSeconds(step.seconds)}`;
		case "hibernate":
			return "Hibernate the server";
		case "wake":
			return "Wake the server";
		default:
			return "Unknown step";
	}
}

/** Move the item at `index` by `delta` (-1 up, +1 down); a no-op at the edges. */
export function moveItem<T>(
	items: readonly T[],
	index: number,
	delta: number
): T[] {
	const target = index + delta;
	if (
		index < 0 ||
		index >= items.length ||
		target < 0 ||
		target >= items.length
	) {
		return [...items];
	}
	const next = [...items];
	const [item] = next.splice(index, 1) as [T];
	next.splice(target, 0, item);
	return next;
}

/** Client-side validation of a step (mirrors ScheduleStepSchema limits). */
export function stepError(step: ScheduleStep): string | null {
	switch (step.type) {
		case "command":
			return step.command.trim() ? null : "Enter a command";
		case "backup":
			if (!step.nameTemplate.trim()) {
				return "Enter a name template";
			}
			return keepLastError(step.keepLast);
		case "wait":
			return Number.isInteger(step.seconds) &&
				step.seconds >= 1 &&
				step.seconds <= 3600
				? null
				: "Between 1 and 3600 seconds";
		default:
			return null;
	}
}

export const RUN_STATUS_VARIANT: Record<
	ScheduleRunStatus,
	"default" | "secondary" | "destructive" | "outline"
> = {
	failed: "destructive",
	running: "secondary",
	skipped: "outline",
	succeeded: "default",
};

/** Merge a live schedule frame into the cached list (F2). */
export function mergeSchedule(
	prev: SchedulesResponse | undefined,
	schedule: ScheduleDto
): SchedulesResponse | undefined {
	if (!prev) {
		return prev;
	}
	const exists = prev.schedules.some((s) => s.id === schedule.id);
	return {
		schedules: exists
			? prev.schedules.map((s) => (s.id === schedule.id ? schedule : s))
			: [...prev.schedules, schedule],
	};
}

/** Validation of a backup step's optional `keepLast` rotation (v3 H9). */
export function keepLastError(keepLast: number | undefined): string | null {
	if (keepLast === undefined) {
		return null;
	}
	return Number.isInteger(keepLast) &&
		keepLast >= MIN_BACKUP_KEEP_LAST &&
		keepLast <= MAX_BACKUP_KEEP_LAST
		? null
		: `Keep between ${MIN_BACKUP_KEEP_LAST} and ${MAX_BACKUP_KEEP_LAST} backups, or leave empty to keep all`;
}

/** Parse the keepLast input: empty keeps every backup (undefined). */
export function parseKeepLast(value: string): number | undefined {
	const trimmed = value.trim();
	return trimmed === "" ? undefined : Number(trimmed);
}

/**
 * Why a schedule is off, when the control plane switched it off (v3 H6):
 * its creator no longer holds the permissions its steps need.
 */
export function scheduleDisabledReason(
	schedule: Pick<ScheduleDto, "enabled" | "lastRun">
): string | null {
	if (
		!schedule.enabled &&
		schedule.lastRun?.reason === "creator_lost_permission"
	) {
		return "Disabled: creator lost permission";
	}
	return null;
}

/** "Created by Ana" / null when the API does not know the creator. */
export function scheduleCreatorLabel(
	schedule: Pick<ScheduleDto, "createdBy">
): string | null {
	const name = schedule.createdBy?.name?.trim();
	return name ? `Created by ${name}` : null;
}
