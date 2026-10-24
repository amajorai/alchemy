import type { GameServerDto } from "@alchemy/shared/api";
import {
	TRIAL,
	TRIAL_LOW_HOURS_THRESHOLD,
	type TrialStatusDto,
} from "@alchemy/shared/plans";

/** Free trial copy and states (v4 F10). */

/**
 * The trial's inactivity deletion (v5), shown where the trial is chosen:
 * "Deleted with its world after 7 days without use (we email you 2 days before)."
 */
export const TRIAL_INACTIVE_DELETION_NOTE = `Deleted with its world after ${TRIAL.inactiveDeleteDays} days without use (we email you ${TRIAL.deletionWarningDays} days before).`;

/** Value of the "Start free" choice in the plan step. */
export const TRIAL_CHOICE = "trial";

/** "12 hours", "1 hour", "45 minutes" (rounded down so it never over-promises). */
export function formatFreeHours(hours: number): string {
	if (hours <= 0) {
		return "no hours";
	}
	if (hours < 1) {
		const minutes = Math.max(1, Math.floor(hours * 60));
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	const whole = Math.floor(hours * 10) / 10;
	const text = Number.isInteger(whole) ? String(whole) : whole.toFixed(1);
	return `${text} hour${whole === 1 ? "" : "s"}`;
}

/**
 * A free-trial server whose owner has no free hours left: every wake path
 * is refused (`trial_exhausted`) until the plan is upgraded.
 */
export function trialHoursUsedUp(
	server: Pick<GameServerDto, "trial"> | null | undefined
): boolean {
	return Boolean(server?.trial && server.trial.freeHoursRemaining <= 0);
}

/** Why the "Start free" option is unavailable, or null when the user may start one. */
export function trialUnavailableText(
	status: Pick<TrialStatusDto, "eligible" | "reason"> | undefined
): string | null {
	if (!status || status.eligible) {
		return null;
	}
	switch (status.reason) {
		case "email_unverified":
			return "Verify your email address to start a free server.";
		case "already_has_trial":
			return `You already have a free server (${TRIAL.maxServersPerUser} per account).`;
		case "hours_exhausted":
			return "Your free hours are used up.";
		case "email_used":
			return "A free server was already started with this email address.";
		case "network_limit":
			return "Free servers from this network are used up for now.";
		default:
			return "Free servers are not available right now.";
	}
}

export interface TrialBannerView {
	description: string;
	title: string;
	tone: "default" | "warning" | "danger";
}

/** Panel banner for a trial server: hours left, low hours, exhausted, pending deletion. */
export function trialBannerView(
	trial: NonNullable<GameServerDto["trial"]>,
	now: number = Date.now()
): TrialBannerView {
	if (trial.deletionScheduledAt) {
		const days = Math.max(
			0,
			Math.ceil((Date.parse(trial.deletionScheduledAt) - now) / 86_400_000)
		);
		return {
			description: `It hasn't run for a while and is deleted in ${days} day${days === 1 ? "" : "s"} unless you start it or upgrade.`,
			title: "This free server is scheduled for deletion",
			tone: "danger",
		};
	}
	if (trial.freeHoursRemaining <= 0) {
		return {
			description:
				"The server sleeps until you upgrade. Your world and files are kept.",
			title: "Free hours used up",
			tone: "danger",
		};
	}
	const left = formatFreeHours(trial.freeHoursRemaining);
	if (trial.freeHoursRemaining < TRIAL_LOW_HOURS_THRESHOLD) {
		return {
			description: `${left} of running time left. Upgrade to keep playing without limits.`,
			title: "Almost out of free hours",
			tone: "warning",
		};
	}
	return {
		description: `${left} of running time left. Sleeping time is free; the server sleeps after ${TRIAL.idleMinutes} idle minutes.`,
		title: "Free trial",
		tone: "default",
	};
}
