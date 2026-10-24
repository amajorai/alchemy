import type { InvitePreview } from "@alchemy/shared/permissions";

/** What the invite accept page shows (F5). */
export type InviteViewState =
	| "ready"
	| "wrong_email"
	| "expired"
	| "revoked"
	| "accepted";

/**
 * Decide the accept page state from the preview and the signed-in user's
 * email. Expiry is re-checked client-side so a page left open past
 * `expiresAt` doesn't offer a button that can only fail.
 */
export function inviteViewState(
	preview: Pick<InvitePreview, "email" | "expiresAt" | "status">,
	sessionEmail: string | null | undefined,
	now = Date.now()
): InviteViewState {
	if (preview.status === "revoked") {
		return "revoked";
	}
	if (preview.status === "accepted") {
		return "accepted";
	}
	if (
		preview.status === "expired" ||
		new Date(preview.expiresAt).getTime() <= now
	) {
		return "expired";
	}
	if (
		!sessionEmail ||
		sessionEmail.trim().toLowerCase() !== preview.email.trim().toLowerCase()
	) {
		return "wrong_email";
	}
	return "ready";
}
