import { browser } from "wxt/browser";

/** Message the popup sends to the background worker to refresh the badge now. */
export const REFRESH_BADGE_MESSAGE = "alchemy:refresh-badge";

export interface RefreshBadgeMessage {
	type: typeof REFRESH_BADGE_MESSAGE;
}

export function isRefreshBadgeMessage(
	value: unknown
): value is RefreshBadgeMessage {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === REFRESH_BADGE_MESSAGE
	);
}

export async function requestBadgeRefresh(): Promise<void> {
	try {
		const message: RefreshBadgeMessage = { type: REFRESH_BADGE_MESSAGE };
		await browser.runtime.sendMessage(message);
	} catch {
		// The background worker may be restarting; the next alarm catches up.
	}
}
