import type { GameServerDto } from "@alchemy/shared/api";
import {
	CRASH_BANNER_WINDOW_MS,
	type CrashAction,
	type CrashSummaryDto,
	explainCrashPrompt,
	MAX_CRASH_INCIDENTS_PER_SERVER,
} from "@alchemy/shared/crashes";
import type { GameId } from "@alchemy/shared/games";
import type { Permission } from "@alchemy/shared/permissions";
import type { PowerState } from "@alchemy/shared/protocol";
import { supportsWorlds } from "@alchemy/shared/worlds";

import { formatAgo } from "./format";

/**
 * v7 P1: crash banner and Crashes list view models. The control plane
 * matches crash signatures; the panel only decides when to show the
 * summary and where its action button leads.
 */

/** Fragment of the Crashes card on the Activity tab ("View details"). */
export const CRASHES_ANCHOR = "crashes";

export interface CrashActionTarget {
	href: string;
	label: string;
	/** Permission the target needs; the button is hidden without it. */
	permission: Permission;
}

/** Where the banner's action button leads for a signature's `action`. */
export function crashActionTarget(
	action: CrashAction,
	basePath: string,
	gameId: GameId
): CrashActionTarget {
	switch (action) {
		case "plan":
			return {
				href: `${basePath}/settings#plan`,
				label: "Change plan",
				permission: "billing",
			};
		case "version":
			return {
				href: `${basePath}/settings#version`,
				label: "Switch version",
				permission: "settings",
			};
		case "mods":
			return {
				href: `${basePath}/mods`,
				label: "Open Mods",
				permission: "mods",
			};
		case "ports":
			return {
				href: `${basePath}/settings#ports`,
				label: "Check ports",
				permission: "settings",
			};
		case "files":
			return supportsWorlds(gameId)
				? {
						href: `${basePath}/worlds`,
						label: "Open Worlds",
						permission: "files.read",
					}
				: {
						href: `${basePath}/files`,
						label: "Open files",
						permission: "files.read",
					};
		default:
			return {
				href: `${basePath}/settings`,
				label: "Open Settings",
				permission: "settings",
			};
	}
}

export interface CrashBannerView {
	/** Primary action for the matched signature; null for an unknown cause. */
	action: CrashActionTarget | null;
	/** Link to the Crashes list ("View details"). */
	detailsHref: string;
	/** Key stored on dismiss ({@link crashDismissKey}). */
	dismissKey: string;
	incidentId: string;
	/** The incident is a crash loop (the agent gave up restarting). */
	loop: boolean;
	/**
	 * Screen-reader title without the relative time ("Crashed: Out of
	 * memory"), so the status live region does not re-announce every tick.
	 */
	srTitle: string;
	/** "Crashed 2 minutes ago: Out of memory" (no cause suffix when unknown). */
	title: string;
}

export interface CrashBannerInput {
	basePath: string;
	/** Incident ids the viewer dismissed. */
	dismissed: ReadonlySet<string>;
	gameId: GameId;
	lastCrash: CrashSummaryDto | null | undefined;
	now: number;
	/** Live power state (socket) or the DTO's. */
	powerState: PowerState | null | undefined;
}

/** Whether the crash summary is still banner-worthy (crashed now, or recent). */
export function crashBannerActive(
	lastCrash: CrashSummaryDto,
	powerState: PowerState | null | undefined,
	now: number
): boolean {
	if (powerState === "crashed") {
		return true;
	}
	const lastAt = Date.parse(lastCrash.lastAt);
	return Number.isFinite(lastAt) && now - lastAt <= CRASH_BANNER_WINDOW_MS;
}

/**
 * Dismissal key of an incident. Escalating to a crash loop re-shows an
 * incident dismissed while it was a single crash; the plain id stays the key
 * for `crashed` so ids stored before this keep working.
 */
export function crashDismissKey(
	crash: Pick<CrashSummaryDto, "id" | "state">
): string {
	return crash.state === "crash_loop" ? `${crash.id}:loop` : crash.id;
}

/** The banner for `GameServerDto.lastCrash`, or null when hidden. */
export function crashBannerView(
	input: CrashBannerInput
): CrashBannerView | null {
	const { lastCrash } = input;
	if (
		!lastCrash ||
		input.dismissed.has(crashDismissKey(lastCrash)) ||
		!crashBannerActive(lastCrash, input.powerState, input.now)
	) {
		return null;
	}
	const verb = lastCrash.state === "crash_loop" ? "Crash loop" : "Crashed";
	// A client clock behind the server must not read "Crashed in 5 seconds".
	const lastAtMs = Date.parse(lastCrash.lastAt);
	const ago = formatAgo(
		Number.isFinite(lastAtMs)
			? Math.min(lastAtMs, input.now)
			: lastCrash.lastAt,
		input.now
	);
	const cause = lastCrash.titles.join(", ");
	return {
		action:
			lastCrash.action && lastCrash.titles.length > 0
				? crashActionTarget(lastCrash.action, input.basePath, input.gameId)
				: null,
		detailsHref: `${input.basePath}/activity#${CRASHES_ANCHOR}`,
		dismissKey: crashDismissKey(lastCrash),
		incidentId: lastCrash.id,
		loop: lastCrash.state === "crash_loop",
		srTitle: cause ? `${verb}: ${cause}` : verb,
		title: cause ? `${verb} ${ago}: ${cause}` : `${verb} ${ago}`,
	};
}

/** `lastCrash` of a server DTO (absent on older APIs). */
export function lastCrashOf(server: GameServerDto): CrashSummaryDto | null {
	return server.lastCrash ?? null;
}

function dismissKey(serverId: string): string {
	return `alchemy:crash-dismissed:${serverId}`;
}

/** Parse the stored dismissed ids (tolerates junk). */
export function parseDismissed(raw: string | null): string[] {
	if (!raw) {
		return [];
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((value): value is string => typeof value === "string")
			: [];
	} catch {
		return [];
	}
}

/** Add an id, keeping the newest {@link MAX_CRASH_INCIDENTS_PER_SERVER}. */
export function addDismissed(ids: readonly string[], id: string): string[] {
	const next = ids.filter((value) => value !== id);
	next.push(id);
	return next.slice(-MAX_CRASH_INCIDENTS_PER_SERVER);
}

export function loadDismissedCrashes(serverId: string): string[] {
	try {
		return parseDismissed(window.localStorage.getItem(dismissKey(serverId)));
	} catch {
		return [];
	}
}

export function saveDismissedCrashes(
	serverId: string,
	ids: readonly string[]
): void {
	try {
		window.localStorage.setItem(dismissKey(serverId), JSON.stringify(ids));
	} catch {
		// Storage unavailable: the banner stays dismissed for this page view.
	}
}

/** Assistant tab URL prefilled with the "explain this crash" prompt. */
export function explainCrashHref(basePath: string, incidentId: string): string {
	const search = new URLSearchParams({
		prompt: explainCrashPrompt(incidentId),
	});
	return `${basePath}/assistant?${search.toString()}`;
}

/** Whether "Explain with assistant" is offered (`features.assistant` false hides it). */
export function assistantAvailable(
	features: { assistant?: boolean } | undefined
): boolean {
	return features?.assistant !== false;
}

/** "Crash loop · 3 crashes" style subtitle of an incident. */
export function crashOccurrencesLabel(
	state: CrashSummaryDto["state"],
	occurrences: number
): string {
	const kind = state === "crash_loop" ? "Crash loop" : "Crash";
	return occurrences > 1 ? `${kind} · ${occurrences} crashes` : kind;
}
