import type { GameServerDto } from "@alchemy/shared/api";
import { TRIAL, TRIAL_LOW_HOURS_THRESHOLD } from "@alchemy/shared/plans";
import { PUBLIC_STATUS_WEB_PATH } from "@alchemy/shared/public-status";

import type { Tone } from "@/lib/format";

/**
 * v4 extras on the server screen and cards: free-trial hours (F10), the
 * outdated-agent hint (F4) and the public status page link (F12). Pure
 * functions over the optional v4 `GameServerDto` fields, so DTOs from older
 * APIs (fields absent) render exactly as before.
 */

const DAY_MS = 86_400_000;
const TRAILING_SLASHES = /\/+$/;

/** "12 hours", "1 hour", "45 minutes"; rounded down so it never over-promises. */
export function formatFreeHours(hours: number): string {
	if (!Number.isFinite(hours) || hours <= 0) {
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

/** Compact hours for chips: "12 h", "1.5 h", "45 min". */
export function formatFreeHoursShort(hours: number): string {
	if (!Number.isFinite(hours) || hours <= 0) {
		return "0 h";
	}
	if (hours < 1) {
		return `${Math.max(1, Math.floor(hours * 60))} min`;
	}
	const whole = Math.floor(hours * 10) / 10;
	return `${Number.isInteger(whole) ? whole : whole.toFixed(1)} h`;
}

export type TrialInfo = NonNullable<GameServerDto["trial"]>;

/** The server's trial info, or null for paid servers and pre-v4 APIs. */
export function trialOf(
	server: Pick<GameServerDto, "trial">
): TrialInfo | null {
	return server.trial ?? null;
}

export interface TrialChipView {
	accessibilityLabel: string;
	label: string;
	tone: Tone;
}

/** Chip on server cards: "Free · 12 h left", warning when low, danger at 0. */
export function trialChip(
	server: Pick<GameServerDto, "trial">
): TrialChipView | null {
	const trial = trialOf(server);
	if (!trial) {
		return null;
	}
	if (trial.freeHoursRemaining <= 0) {
		return {
			accessibilityLabel: "Free trial, no free hours left",
			label: "Free · 0 h left",
			tone: "danger",
		};
	}
	return {
		accessibilityLabel: `Free trial, ${formatFreeHours(trial.freeHoursRemaining)} left`,
		label: `Free · ${formatFreeHoursShort(trial.freeHoursRemaining)} left`,
		tone:
			trial.freeHoursRemaining < TRIAL_LOW_HOURS_THRESHOLD
				? "warning"
				: "default",
	};
}

export interface TrialBannerView {
	description: string;
	title: string;
	tone: "default" | "warning" | "danger";
}

/** Banner on the server screen: hours left, low, used up, or pending deletion. */
export function trialBanner(
	trial: TrialInfo,
	now: number = Date.now()
): TrialBannerView {
	if (trial.deletionScheduledAt) {
		const at = Date.parse(trial.deletionScheduledAt);
		const days = Number.isFinite(at)
			? Math.max(0, Math.ceil((at - now) / DAY_MS))
			: TRIAL.deletionWarningDays;
		return {
			description: `It hasn't run for a while and is deleted in ${days} day${days === 1 ? "" : "s"} unless you start it or upgrade.`,
			title: "This free server is scheduled for deletion",
			tone: "danger",
		};
	}
	if (trial.freeHoursRemaining <= 0) {
		return {
			description:
				"The server sleeps until you upgrade in the web panel. Your world and files are kept.",
			title: "Free hours used up",
			tone: "danger",
		};
	}
	const left = formatFreeHours(trial.freeHoursRemaining);
	if (trial.freeHoursRemaining < TRIAL_LOW_HOURS_THRESHOLD) {
		return {
			description: `${left} of running time left. Upgrade in the web panel to keep playing without limits.`,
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

/** Whether to show the "update available" hint: the agent is outdated and the VM is up. */
export function showAgentUpdateHint(
	server: Pick<GameServerDto, "agentOutdated" | "status">
): boolean {
	return server.agentOutdated === true && server.status === "active";
}

/** Path of the server's public status page (`/s/<label>`), or null when not published. */
export function publicStatusPath(
	server: Pick<GameServerDto, "publicStatus" | "subdomain">
): string | null {
	if (!(server.publicStatus?.enabled && server.subdomain)) {
		return null;
	}
	return `${PUBLIC_STATUS_WEB_PATH}/${encodeURIComponent(server.subdomain)}`;
}

/** Absolute status page URL on the web app, or null without a page or a web URL. */
export function publicStatusUrl(
	server: Pick<GameServerDto, "publicStatus" | "subdomain">,
	webUrl: string | undefined
): string | null {
	const path = publicStatusPath(server);
	const base = webUrl?.trim().replace(TRAILING_SLASHES, "");
	if (!(path && base)) {
		return null;
	}
	try {
		const url = new URL(path.slice(1), `${base}/`);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.toString()
			: null;
	} catch {
		return null;
	}
}
