import { z } from "zod";

import type { Permission } from "./permissions";

/**
 * Scheduled tasks (F2). Each server has up to {@link MAX_SCHEDULES_PER_SERVER}
 * schedules; each schedule is a 5-field cron expression evaluated in an IANA
 * time zone plus an ordered list of steps. The control plane's scheduler
 * (apps/server/src/scheduler) computes `nextRunAt` server-side (croner),
 * claims due schedules with an atomic Mongo update (no double runs across
 * restarts or replicas) and records the last run's status and log.
 *
 * Steps run sequentially; the first failing step fails the run and the rest
 * are skipped. `onlyWhenEmpty` skips the whole run (status "skipped") when
 * the game reports players online > 0 at the time the run starts.
 */

export const MAX_SCHEDULES_PER_SERVER = 20;
export const MAX_SCHEDULE_STEPS = 20;
export const MAX_WAIT_SECONDS = 3600;
/** Max size of a stored run log (characters). */
export const SCHEDULE_LOG_MAX_CHARS = 16 * 1024;
/** Minimum spacing between two runs of one schedule (enforced on nextRunAt). */
export const MIN_SCHEDULE_INTERVAL_MS = 5 * 60_000;
/** Bounds of a backup step's `keepLast` rotation (v3 H9; the agent keeps at most 20 backups). */
export const MIN_BACKUP_KEEP_LAST = 1;
export const MAX_BACKUP_KEEP_LAST = 20;

/**
 * Syntax check for a 5-field cron expression (minute hour day-of-month month
 * day-of-week). Accepts numbers, `*`, ranges `a-b`, steps on a wildcard or a
 * range (stepped `*`, `a-b/n`; croner rejects `x/n`), lists `a,b` and 3-letter
 * month/day names. Semantic validation (ranges, impossible dates) is done
 * server-side by the cron library.
 */
const CRON_FIELD =
	/^(\*(\/\d+)?|[0-9A-Za-z]+(-[0-9A-Za-z]+(\/\d+)?)?)(,(\*(\/\d+)?|[0-9A-Za-z]+(-[0-9A-Za-z]+(\/\d+)?)?))*$/;

const WHITESPACE = /\s+/;

export function isCronSyntax(expression: string): boolean {
	const fields = expression.trim().split(WHITESPACE);
	return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field));
}

export const CronExpressionSchema = z
	.string()
	.trim()
	.max(120)
	.refine(isCronSyntax, {
		message:
			"Must be a 5-field cron expression: minute hour day-of-month month day-of-week",
	});

/** IANA zone name, validated with Intl (works in Bun, Node, browsers, Hermes). */
export function isValidTimeZone(zone: string): boolean {
	try {
		const format = new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return format.resolvedOptions().timeZone.length > 0;
	} catch {
		return false;
	}
}

export const TimeZoneSchema = z
	.string()
	.min(1)
	.max(64)
	.refine(isValidTimeZone, { message: "Unknown time zone" });

/** Power actions a schedule may run (a subset of api.ts PowerAction; no kill). */
export const SchedulePowerActionSchema = z.enum(["start", "stop", "restart"]);
export type SchedulePowerAction = z.infer<typeof SchedulePowerActionSchema>;

export const ScheduleStepSchema = z.discriminatedUnion("type", [
	z.object({
		action: SchedulePowerActionSchema,
		type: z.literal("power"),
	}),
	z.object({
		command: z.string().trim().min(1).max(4096),
		type: z.literal("command"),
	}),
	/**
	 * `nameTemplate` tokens: see {@link renderBackupName}. `keepLast` (v3 H9):
	 * after the backup, delete the oldest backups created by this schedule
	 * beyond that count (agents with feature "disk-events"); unset keeps all.
	 */
	z.object({
		keepLast: z
			.number()
			.int()
			.min(MIN_BACKUP_KEEP_LAST)
			.max(MAX_BACKUP_KEEP_LAST)
			.optional(),
		nameTemplate: z
			.string()
			.trim()
			.min(1)
			.max(100)
			.default("Scheduled {date} {time}"),
		/**
		 * v4 F2: also copy the backup offsite (needs the platform bucket, an
		 * agent with "offsite-backups" and a plan with backup slots; the step
		 * fails otherwise). With `keepLast`, the schedule's remote copies are
		 * rotated too; remote copies also expire after the plan's
		 * `backupRetentionDays`. Default false.
		 */
		offsite: z.boolean().optional(),
		type: z.literal("backup"),
	}),
	z.object({ type: z.literal("hibernate") }),
	z.object({ type: z.literal("wake") }),
	z.object({
		seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS),
		type: z.literal("wait"),
	}),
]);
export type ScheduleStep = z.infer<typeof ScheduleStepSchema>;
export type ScheduleStepType = ScheduleStep["type"];

/**
 * Permission each step type exercises when it runs. A schedule runs with the
 * server's full authority, so writing or running one must not grant more than
 * the caller already holds (`schedules` alone is not enough for a command).
 */
export const SCHEDULE_STEP_PERMISSIONS: Record<
	ScheduleStepType,
	Permission | null
> = {
	backup: "backups",
	command: "console.write",
	hibernate: "power",
	power: "power",
	wait: null,
	wake: "power",
};

/** Distinct permissions needed to run `steps`. */
export function requiredStepPermissions(
	steps: readonly { type: ScheduleStepType }[]
): Permission[] {
	const required = new Set<Permission>();
	for (const step of steps) {
		const permission = SCHEDULE_STEP_PERMISSIONS[step.type];
		if (permission) {
			required.add(permission);
		}
	}
	return [...required];
}

export const ScheduleRunStatusSchema = z.enum([
	"running",
	"succeeded",
	"failed",
	"skipped",
]);
export type ScheduleRunStatus = z.infer<typeof ScheduleRunStatusSchema>;

/**
 * Why a run was skipped or failed without running its steps (v3 H6).
 * "creator_lost_permission": the schedule's creator no longer holds every
 * permission its steps need (`requiredStepPermissions`); the run is
 * skipped and the schedule disabled.
 */
export const ScheduleRunReasonSchema = z.enum(["creator_lost_permission"]);
export type ScheduleRunReason = z.infer<typeof ScheduleRunReasonSchema>;

export const ScheduleRunSchema = z.object({
	finishedAt: z.string().nullable(),
	/** Plain-text log, one line per step ("[1/3] backup: Scheduled 2026-…"). */
	log: z.string(),
	/** Set for runs skipped by the control plane (v3 H6); absent on older APIs. */
	reason: ScheduleRunReasonSchema.optional(),
	startedAt: z.string(),
	status: ScheduleRunStatusSchema,
	/** "schedule" (cron), "manual" (run now). */
	trigger: z.enum(["schedule", "manual"]),
});
export type ScheduleRun = z.infer<typeof ScheduleRunSchema>;

/** The user who created a schedule; its runs are checked against their access (v3 H6). */
export const ScheduleCreatorSchema = z.object({
	id: z.string(),
	name: z.string(),
});
export type ScheduleCreator = z.infer<typeof ScheduleCreatorSchema>;

export const ScheduleDtoSchema = z.object({
	createdAt: z.string(),
	/**
	 * Creator (v3 H6). Absent on older APIs; null when the creator is unknown
	 * (schedules created before v3 or a deleted user).
	 */
	createdBy: ScheduleCreatorSchema.nullable().optional(),
	cron: z.string(),
	enabled: z.boolean(),
	id: z.string(),
	lastRun: ScheduleRunSchema.nullable(),
	name: z.string(),
	/** Next fire time (ISO); null when disabled. */
	nextRunAt: z.string().nullable(),
	onlyWhenEmpty: z.boolean(),
	serverId: z.string(),
	steps: z.array(ScheduleStepSchema),
	timezone: z.string(),
	updatedAt: z.string(),
});
export type ScheduleDto = z.infer<typeof ScheduleDtoSchema>;

export const CreateScheduleInputSchema = z.object({
	cron: CronExpressionSchema,
	enabled: z.boolean().default(true),
	name: z.string().trim().min(1).max(64),
	onlyWhenEmpty: z.boolean().default(false),
	steps: z.array(ScheduleStepSchema).min(1).max(MAX_SCHEDULE_STEPS),
	timezone: TimeZoneSchema.default("UTC"),
});
export type CreateScheduleInput = z.input<typeof CreateScheduleInputSchema>;

export const UpdateScheduleInputSchema = z.object({
	cron: CronExpressionSchema.optional(),
	enabled: z.boolean().optional(),
	name: z.string().trim().min(1).max(64).optional(),
	onlyWhenEmpty: z.boolean().optional(),
	steps: z.array(ScheduleStepSchema).min(1).max(MAX_SCHEDULE_STEPS).optional(),
	timezone: TimeZoneSchema.optional(),
});
export type UpdateScheduleInput = z.input<typeof UpdateScheduleInputSchema>;

export const SchedulesResponseSchema = z.object({
	schedules: z.array(ScheduleDtoSchema),
});
export type SchedulesResponse = z.infer<typeof SchedulesResponseSchema>;

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * Expand a backup name template. Tokens: `{date}` (YYYY-MM-DD), `{time}`
 * (HH-mm), `{server}` (server name), `{schedule}` (schedule name). Date
 * and time are rendered in `timezone`. The result is trimmed to 100 chars
 * (the `backup.create` limit).
 */
export function renderBackupName(
	template: string,
	ctx: {
		date: Date;
		scheduleName: string;
		serverName: string;
		timezone: string;
	}
): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			day: "2-digit",
			hour: "2-digit",
			hourCycle: "h23",
			minute: "2-digit",
			month: "2-digit",
			timeZone: ctx.timezone,
			year: "numeric",
		})
			.formatToParts(ctx.date)
			.map((part) => [part.type, part.value])
	) as Record<string, string>;
	const date = `${parts.year}-${parts.month}-${parts.day}`;
	const time = `${pad(Number(parts.hour))}-${parts.minute}`;
	const name = template
		.replaceAll("{date}", date)
		.replaceAll("{time}", time)
		.replaceAll("{server}", ctx.serverName)
		.replaceAll("{schedule}", ctx.scheduleName)
		.trim()
		.slice(0, 100);
	return name.length > 0 ? name : `Scheduled ${date} ${time}`;
}
