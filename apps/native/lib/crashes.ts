import type { GameServerDto } from "@alchemy/shared/api";
import {
	CRASH_BANNER_WINDOW_MS,
	type CrashSummaryDto,
} from "@alchemy/shared/crashes";
import type { PowerState } from "@alchemy/shared/protocol";

/**
 * Read-only crash summary on the server screen (v7 P1). The API sends
 * `GameServerDto.lastCrash` only to callers with `console.read`, and older
 * APIs omit it, so absent means "nothing to show". The web panel owns the
 * full incident list and the "Explain with assistant" action.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface CrashSummaryView {
	/** Spoken label for screen readers. */
	accessibilityLabel: string;
	/** Second line: advice for a known cause, or where to look. */
	detail: string;
	/** "Crashed 2 min ago: Out of memory". */
	title: string;
}

/** "just now", "2 min ago", "3 h ago", "2 days ago". */
export function crashAge(atMs: number, now: number): string {
	const diff = Math.max(0, now - atMs);
	if (diff < MINUTE_MS) {
		return "just now";
	}
	if (diff < HOUR_MS) {
		return `${Math.floor(diff / MINUTE_MS)} min ago`;
	}
	if (diff < DAY_MS) {
		return `${Math.floor(diff / HOUR_MS)} h ago`;
	}
	const days = Math.floor(diff / DAY_MS);
	return `${days} day${days === 1 ? "" : "s"} ago`;
}

/**
 * Whether to show the summary: while the game is crashed, or for
 * `CRASH_BANNER_WINDOW_MS` after the incident's last crash.
 */
export function showCrashSummary(
	lastCrash: CrashSummaryDto,
	powerState: PowerState | null,
	now: number
): boolean {
	if (powerState === "crashed") {
		return true;
	}
	const lastAt = Date.parse(lastCrash.lastAt);
	return Number.isFinite(lastAt) && now - lastAt <= CRASH_BANNER_WINDOW_MS;
}

/** The summary to render, or null when there is none or it is too old. */
export function crashSummaryView(
	server: Pick<GameServerDto, "lastCrash">,
	powerState: PowerState | null,
	now: number = Date.now()
): CrashSummaryView | null {
	const { lastCrash } = server;
	if (!(lastCrash && showCrashSummary(lastCrash, powerState, now))) {
		return null;
	}
	const lastAt = Date.parse(lastCrash.lastAt);
	const age = crashAge(Number.isFinite(lastAt) ? lastAt : now, now);
	const verb =
		lastCrash.state === "crash_loop" ? "Crashing repeatedly" : "Crashed";
	const cause = lastCrash.titles.join(", ");
	const title = cause ? `${verb} ${age}: ${cause}` : `${verb} ${age}`;
	const detail = cause
		? "Open the server in the web panel for the fix and the full crash details."
		: "The cause wasn't recognised. Check the console, or open the crash details in the web panel.";
	return {
		accessibilityLabel: cause
			? `${verb} ${age}. Likely cause: ${cause}`
			: `${verb} ${age}. Cause unknown`,
		detail,
		title,
	};
}
