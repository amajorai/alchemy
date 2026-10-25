import type { GameId } from "./games";
import type { Permission } from "./permissions";
import {
	type CreateScheduleInput,
	requiredStepPermissions,
	type ScheduleStep,
} from "./schedules";

/**
 * v7 P2: one-click schedule templates. Pure client-side data over the
 * existing schedule contract: the web panel prefills the schedule editor
 * from a template, the user reviews it and saves through the normal
 * `POST /api/servers/:id/schedules` (no server change). Command text comes
 * from {@link broadcastCommand} / {@link saveWorldCommand}, which the
 * console quick commands use too.
 */

export const SCHEDULE_TEMPLATE_IDS = [
	"daily-restart-warnings",
	"nightly-backup",
	"sleep-overnight",
	"save-world",
	"weekly-backup-restart",
] as const;
export type ScheduleTemplateId = (typeof SCHEDULE_TEMPLATE_IDS)[number];

/** Facts about the server a template adapts to. */
export interface ScheduleTemplateContext {
	/** The plan has offsite backup slots (`backupSlots > 0`). */
	readonly backupSlots: boolean;
	readonly gameId: GameId;
	/** CatalogFeatures.offsiteBackups (platform bucket configured). */
	readonly offsiteBackups: boolean;
	/** IANA zone for the drafts (the panel passes the browser's zone). */
	readonly timezone: string;
	/** Trial servers already auto-hibernate; templates that only sleep are hidden. */
	readonly trial: boolean;
}

/** A schedule the editor is prefilled with (a valid `CreateScheduleInput`). */
export type ScheduleDraft = Required<
	Pick<
		CreateScheduleInput,
		"cron" | "enabled" | "name" | "onlyWhenEmpty" | "steps" | "timezone"
	>
>;

export interface ScheduleTemplate {
	/** Extra availability check beyond `games` (default: available). */
	readonly available?: (ctx: ScheduleTemplateContext) => boolean;
	readonly description: string;
	readonly games: readonly GameId[] | "*";
	readonly id: ScheduleTemplateId;
	readonly label: string;
	/** One or more schedules (e.g. hibernate + wake). */
	readonly schedules: (ctx: ScheduleTemplateContext) => ScheduleDraft[];
}

/** Console command that broadcasts `message` to every player. */
export function broadcastCommand(_gameId: GameId, message: string): string {
	// Minecraft (Java and Bedrock) and the Source games all use `say`.
	return `say ${message}`;
}

/** Console command that flushes the world to disk, or null when the game has none. */
export function saveWorldCommand(gameId: GameId): string | null {
	return gameId === "minecraft-java" ? "save-all" : null;
}

const command = (text: string): ScheduleStep => ({
	command: text,
	type: "command",
});
const wait = (seconds: number): ScheduleStep => ({ seconds, type: "wait" });

/** Countdown warnings: `say` at each mark (minutes), waiting in between, ending at 0. */
function warningSteps(
	gameId: GameId,
	marks: readonly number[]
): ScheduleStep[] {
	const steps: ScheduleStep[] = [];
	for (const [index, minutes] of marks.entries()) {
		const unit = minutes === 1 ? "minute" : "minutes";
		steps.push(
			command(
				broadcastCommand(gameId, `Server restarting in ${minutes} ${unit}`)
			)
		);
		const next = marks[index + 1] ?? 0;
		steps.push(wait((minutes - next) * 60));
	}
	return steps;
}

function saveSteps(gameId: GameId): ScheduleStep[] {
	const save = saveWorldCommand(gameId);
	return save ? [command(save), wait(5)] : [];
}

function draft(
	ctx: ScheduleTemplateContext,
	fields: Pick<ScheduleDraft, "cron" | "name" | "steps"> &
		Partial<Pick<ScheduleDraft, "onlyWhenEmpty">>
): ScheduleDraft {
	return {
		enabled: true,
		onlyWhenEmpty: false,
		timezone: ctx.timezone,
		...fields,
	};
}

const offsite = (ctx: ScheduleTemplateContext) =>
	ctx.offsiteBackups && ctx.backupSlots;

export const SCHEDULE_TEMPLATES: readonly ScheduleTemplate[] = [
	{
		description:
			"Restarts every day at 05:00 and warns players 15, 5 and 1 minutes before.",
		games: "*",
		id: "daily-restart-warnings",
		label: "Daily restart with warnings",
		schedules: (ctx) => [
			draft(ctx, {
				cron: "0 5 * * *",
				name: "Daily restart",
				steps: [
					...warningSteps(ctx.gameId, [15, 5, 1]),
					...saveSteps(ctx.gameId),
					{ action: "restart", type: "power" },
				],
			}),
		],
	},
	{
		description:
			"Backs up every night at 03:30 and keeps the last 7 (copied offsite when your plan includes it).",
		games: "*",
		id: "nightly-backup",
		label: "Nightly backup, keep 7",
		schedules: (ctx) => [
			draft(ctx, {
				cron: "30 3 * * *",
				name: "Nightly backup",
				steps: [
					{
						keepLast: 7,
						nameTemplate: "Nightly {date}",
						offsite: offsite(ctx),
						type: "backup",
					},
				],
			}),
		],
	},
	{
		available: (ctx) => !ctx.trial,
		description:
			"Hibernates at 02:00 when nobody is online and wakes again at 16:00, so you only pay for the hours people play.",
		games: "*",
		id: "sleep-overnight",
		label: "Sleep overnight",
		schedules: (ctx) => [
			draft(ctx, {
				cron: "0 2 * * *",
				name: "Sleep at night",
				onlyWhenEmpty: true,
				steps: [{ type: "hibernate" }],
			}),
			draft(ctx, {
				cron: "0 16 * * *",
				name: "Wake in the afternoon",
				steps: [{ type: "wake" }],
			}),
		],
	},
	{
		description: "Saves the world to disk every 30 minutes.",
		games: ["minecraft-java"],
		id: "save-world",
		label: "Save world every 30 min",
		schedules: (ctx) => [
			draft(ctx, {
				cron: "*/30 * * * *",
				name: "Save world",
				steps: [command(saveWorldCommand(ctx.gameId) ?? "save-all")],
			}),
		],
	},
	{
		description:
			"Every Sunday at 04:00: warns players, stops the server, takes a backup (keeps 4) and starts it again.",
		games: "*",
		id: "weekly-backup-restart",
		label: "Weekly world backup + restart",
		schedules: (ctx) => [
			draft(ctx, {
				cron: "0 4 * * 0",
				name: "Weekly backup and restart",
				steps: [
					...warningSteps(ctx.gameId, [5, 1]),
					...saveSteps(ctx.gameId),
					{ action: "stop", type: "power" },
					{
						keepLast: 4,
						nameTemplate: "Weekly {date}",
						offsite: offsite(ctx),
						type: "backup",
					},
					{ action: "start", type: "power" },
				],
			}),
		],
	},
];

/** Templates offered for a server (game filter + `available`). */
export function scheduleTemplatesFor(
	ctx: ScheduleTemplateContext
): ScheduleTemplate[] {
	return SCHEDULE_TEMPLATES.filter(
		(template) =>
			(template.games === "*" || template.games.includes(ctx.gameId)) &&
			(template.available?.(ctx) ?? true)
	);
}

/** Permissions the caller needs to save every schedule of a template. */
export function scheduleTemplatePermissions(
	template: ScheduleTemplate,
	ctx: ScheduleTemplateContext
): Permission[] {
	const required = new Set<Permission>(["schedules"]);
	for (const schedule of template.schedules(ctx)) {
		for (const permission of requiredStepPermissions(schedule.steps)) {
			required.add(permission);
		}
	}
	return [...required];
}
