import type { AccountDeletionStatusDto } from "@alchemy/shared/account-deletion";
import {
	ACCOUNT_DELETION_GRACE_DAYS,
	deletionConfirmationMatches,
} from "@alchemy/shared/account-deletion";
import type { AccountDto } from "@alchemy/shared/api";
import { LEGAL_VERSION, type SignUpConsent } from "@alchemy/shared/legal";

import { routes } from "@/lib/routes";

/**
 * Account-level v5 flows: sign-up consent and re-consent (B6), data export
 * and deletion with a grace period (H7).
 */

/** Extra Better Auth `signUp.email` fields once the checkbox is ticked. */
export function signUpConsentFields(): SignUpConsent {
	return { acceptTerms: true, termsVersion: LEGAL_VERSION };
}

/**
 * Whether to show the re-consent dialog: the API says consent is required
 * (terms changed, or never accepted). Absent `consent` (older API) never
 * prompts.
 */
export function consentPromptNeeded(
	account: Pick<AccountDto, "consent"> | undefined
): boolean {
	return account?.consent?.required === true;
}

/**
 * Routes that stay reachable while consent is pending: the legal texts plus
 * the exit paths (data export, account deletion, support). The API only
 * gates create and pay paths on consent, so these never need it.
 */
export const CONSENT_EXEMPT_PREFIXES = [
	"/legal",
	routes.accountData,
	routes.support,
] as const;

function consentExemptPath(pathname: string): boolean {
	return CONSENT_EXEMPT_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
	);
}

export type ConsentNotice = "dialog" | "banner" | null;

/**
 * How to ask for pending consent: the dialog, a persistent banner (after the
 * user chose "Not now", or on an exempt route), or nothing. Never blocks
 * stopping or deleting servers, exporting data or deleting the account.
 */
export function consentNotice(input: {
	account: Pick<AccountDto, "consent"> | undefined;
	dismissed: boolean;
	pathname: string;
}): ConsentNotice {
	if (!consentPromptNeeded(input.account)) {
		return null;
	}
	if (input.dismissed || consentExemptPath(input.pathname)) {
		return "banner";
	}
	return "dialog";
}

/** Banner copy while consent is pending. */
export const CONSENT_BANNER_TEXT =
	"Accept the updated terms to create or pay for servers. You can still stop or delete servers, export your data or delete your account.";

/** Whether the user accepted an earlier version (re-consent) or none yet. */
export function consentPromptKind(
	account: Pick<AccountDto, "consent">
): "updated" | "first" {
	return account.consent?.termsVersion ? "updated" : "first";
}

/** A scheduled deletion, or null (none, or an older API). */
export function scheduledDeletion(
	account: Pick<AccountDto, "deletion"> | undefined
): AccountDeletionStatusDto | null {
	return account?.deletion?.state === "scheduled" ? account.deletion : null;
}

/** Whole days until the purge (never negative). */
export function daysUntilPurge(
	status: Pick<AccountDeletionStatusDto, "purgeAt">,
	now: number = Date.now()
): number {
	if (!status.purgeAt) {
		return 0;
	}
	return Math.max(
		0,
		Math.ceil((Date.parse(status.purgeAt) - now) / 86_400_000)
	);
}

/** Banner text for a scheduled deletion. */
export function deletionBannerText(
	status: Pick<AccountDeletionStatusDto, "pendingServerTeardowns" | "purgeAt">,
	now: number = Date.now()
): string {
	const days = daysUntilPurge(status, now);
	const when =
		days === 0 ? "within a day" : `in ${days} day${days === 1 ? "" : "s"}`;
	const teardown =
		status.pendingServerTeardowns > 0
			? ` ${status.pendingServerTeardowns} server${status.pendingServerTeardowns === 1 ? " is" : "s are"} still being removed.`
			: "";
	return `Your account and its data are deleted ${when}. You can cancel until then; deleted servers and canceled subscriptions are not restored.${teardown}`;
}

/** Whether the typed confirmation matches the account email. */
export function deletionConfirmed(typed: string, email: string): boolean {
	return typed.trim() !== "" && deletionConfirmationMatches(typed, email);
}

/** Grace period sentence for the delete dialog. */
export function gracePeriodText(
	days: number = ACCOUNT_DELETION_GRACE_DAYS
): string {
	return `Your data is purged after ${days} days. Until then you can sign in and cancel the deletion.`;
}

const UNSAFE_FILE_CHARS = /[^A-Za-z0-9_-]/g;

/** File name of the JSON export download. */
export function exportFileName(userId: string, now: Date = new Date()): string {
	const day = now.toISOString().slice(0, 10);
	const safeId = userId.replace(UNSAFE_FILE_CHARS, "");
	return `alchemy-account-${safeId || "export"}-${day}.json`;
}
