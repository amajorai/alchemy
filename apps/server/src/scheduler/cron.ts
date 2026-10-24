import { MIN_SCHEDULE_INTERVAL_MS } from "@alchemy/shared/schedules";
import { Cron } from "croner";

const CHECKED_RUNS = 5;

function cronFor(cron: string, timezone: string): Cron {
	return new Cron(cron.trim(), { paused: true, timezone });
}

/** Next fire time strictly after `after` (null when the pattern never fires again). */
export function nextRun(
	cron: string,
	timezone: string,
	after: Date
): Date | null {
	return cronFor(cron, timezone).nextRun(after);
}

/**
 * Semantic validation (the shared schema only checks the syntax): an error
 * message when croner rejects the pattern, it never fires, or two of the
 * next runs are closer than MIN_SCHEDULE_INTERVAL_MS.
 */
export function validateCron(
	cron: string,
	timezone: string,
	now = new Date()
): string | null {
	let runs: Date[];
	try {
		runs = cronFor(cron, timezone).nextRuns(CHECKED_RUNS + 1, now);
	} catch (error) {
		return `Invalid cron expression: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (runs.length === 0) {
		return "This cron expression never fires";
	}
	for (let i = 1; i < runs.length; i += 1) {
		const previous = runs[i - 1] as Date;
		const current = runs[i] as Date;
		if (current.getTime() - previous.getTime() < MIN_SCHEDULE_INTERVAL_MS) {
			return `Schedules may run at most every ${Math.round(MIN_SCHEDULE_INTERVAL_MS / 60_000)} minutes`;
		}
	}
	return null;
}
