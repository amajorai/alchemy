import { z } from "zod";

/**
 * Account deletion (v5 H7; GDPR erasure, required by Apple for the native
 * app). Leaf module (no imports from `api.ts`) so `AccountDto` can embed
 * the status.
 *
 *   GET    /api/account/deletion                      -> AccountDeletionStatusDto  (session)
 *   POST   /api/account/deletion RequestAccountDeletionInput -> AccountDeletionStatusDto (session)
 *   DELETE /api/account/deletion                      -> AccountDeletionStatusDto  (session; cancel within the grace period)
 *
 * A request (409 `servers_busy` while an owned server is provisioning,
 * waking, hibernating or deleting; 400 `confirmation_mismatch` when
 * `confirmEmail` differs from the account email):
 * 1. queues a destroy job for every owned server (Volumes and offsite
 *    backups included) and cancels their Polar subscriptions at once;
 * 2. removes memberships of other servers, pending invites, notification
 *    channels, API keys and the SFTP credential, and revokes all other
 *    sessions;
 * 3. marks the account `scheduled`: sign-in still works, but every route
 *    except GET /api/account, the deletion routes, export and sign-out
 *    answers 403 `deletion_pending`.
 * After {@link ACCOUNT_DELETION_GRACE_DAYS} the purge job deletes the user,
 * its sessions, accounts, trial records and usage outbox rows, and
 * anonymizes its activity-log entries (`userId: null`, actor
 * "deleted user"). Cancelling restores sign-in only; destroyed servers
 * and canceled subscriptions are not restored.
 */

/** Days between the request and the purge (cancellable meanwhile). */
export const ACCOUNT_DELETION_GRACE_DAYS = 14;

/** Activity-log actor name shown for purged users. */
export const DELETED_USER_NAME = "Deleted user";

export const AccountDeletionStateSchema = z.enum([
	/** No deletion requested. */
	"none",
	/** Requested; servers are being torn down; purge at `purgeAt`. */
	"scheduled",
]);
export type AccountDeletionState = z.infer<typeof AccountDeletionStateSchema>;

export const AccountDeletionStatusDtoSchema = z.object({
	/** Owned servers whose destroy job has not finished yet. */
	pendingServerTeardowns: z.number().int().min(0),
	/** When the account data will be purged; null for "none". */
	purgeAt: z.string().nullable(),
	requestedAt: z.string().nullable(),
	state: AccountDeletionStateSchema,
});
export type AccountDeletionStatusDto = z.infer<
	typeof AccountDeletionStatusDtoSchema
>;

export const RequestAccountDeletionInputSchema = z.object({
	/** Must equal the account email (case-insensitive). */
	confirmEmail: z.string().trim().min(3).max(254),
	/** Optional free-text reason, stored without the user id after the purge. */
	reason: z.string().trim().max(1000).optional(),
});
export type RequestAccountDeletionInput = z.infer<
	typeof RequestAccountDeletionInputSchema
>;

/** Whether `confirmEmail` matches the account email. */
export function deletionConfirmationMatches(
	confirmEmail: string,
	accountEmail: string
): boolean {
	return (
		confirmEmail.trim().toLowerCase() === accountEmail.trim().toLowerCase()
	);
}

/** The purge time for a request made at `requestedAt`. */
export function accountPurgeAt(requestedAt: Date): Date {
	return new Date(
		requestedAt.getTime() + ACCOUNT_DELETION_GRACE_DAYS * 86_400_000
	);
}
