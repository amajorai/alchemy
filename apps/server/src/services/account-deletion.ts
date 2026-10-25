import type { PolarClient } from "@alchemy/auth/lib/payments";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	AccountDeletion,
	type AccountDeletionFields,
} from "@alchemy/db/models/account-deletion.model";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { CrashIncident } from "@alchemy/db/models/crash-incident.model";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { ServerInvite } from "@alchemy/db/models/server-invite.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { SftpCredential } from "@alchemy/db/models/sftp-credential.model";
import { TrialAccount } from "@alchemy/db/models/trial-account.model";
import { TrialClaim } from "@alchemy/db/models/trial-claim.model";
import { UsageMinimum } from "@alchemy/db/models/usage-minimum.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";
import { WaitlistEntry } from "@alchemy/db/models/waitlist-entry.model";
import {
	type AccountDeletionStatusDto,
	accountPurgeAt,
	DELETED_USER_NAME,
	deletionConfirmationMatches,
	type RequestAccountDeletionInput,
} from "@alchemy/shared/account-deletion";
import type { ServerStatus } from "@alchemy/shared/api";
import mongoose from "mongoose";

import { ApiHttpError, conflict } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { AppDeps } from "../types";
import { requestServerDeletion } from "./server-delete";

const log = createLogger("account-deletion");

/** Owned servers in these states refuse a deletion request (409 `servers_busy`). */
export const DELETION_BUSY_STATUSES: readonly ServerStatus[] = [
	"provisioning",
	"waking",
	"hibernating",
	"deleting",
];

/** Due deletions purged per sweep. */
const PURGE_BATCH = 20;

export type AccountDeletionDeps = Pick<
	AppDeps,
	"apiKeys" | "billing" | "bus" | "queue" | "sftp" | "store"
>;

interface DeletingUser {
	email: string;
	id: string;
}

function noneStatus(): AccountDeletionStatusDto {
	return {
		pendingServerTeardowns: 0,
		purgeAt: null,
		requestedAt: null,
		state: "none",
	};
}

async function pendingTeardowns(userId: string): Promise<number> {
	return await GameServer.countDocuments({
		status: { $ne: "deleted" },
		userId,
	}).exec();
}

async function scheduledFor(
	userId: string
): Promise<(AccountDeletionFields & { _id: mongoose.Types.ObjectId }) | null> {
	return await AccountDeletion.findOne({ status: "scheduled", userId })
		.lean<AccountDeletionFields & { _id: mongoose.Types.ObjectId }>()
		.exec();
}

/** `GET /api/account/deletion` (and `AccountDto.deletion`). */
export async function accountDeletionStatus(
	userId: string
): Promise<AccountDeletionStatusDto> {
	const scheduled = await scheduledFor(userId);
	if (!scheduled) {
		return noneStatus();
	}
	return {
		pendingServerTeardowns: await pendingTeardowns(userId),
		purgeAt: scheduled.purgeAt.toISOString(),
		requestedAt: scheduled.requestedAt.toISOString(),
		state: "scheduled",
	};
}

/**
 * `POST /api/account/deletion` (v5 H7): tear down every owned server
 * (destroy jobs, Polar subscriptions revoked), remove the account's
 * memberships, invites, notification channels, API keys and SFTP
 * credential, revoke its other sessions and schedule the purge after
 * `ACCOUNT_DELETION_GRACE_DAYS`. Idempotent while scheduled.
 */
export async function requestAccountDeletion(
	deps: AccountDeletionDeps,
	user: DeletingUser,
	input: RequestAccountDeletionInput,
	options: { keepSessionId?: string | null; now?: Date } = {}
): Promise<AccountDeletionStatusDto> {
	if (!deletionConfirmationMatches(input.confirmEmail, user.email)) {
		throw new ApiHttpError(
			400,
			"confirmation_mismatch",
			"Type the account's email address to confirm the deletion"
		);
	}
	if (await scheduledFor(user.id)) {
		return await accountDeletionStatus(user.id);
	}
	const owned = await GameServer.find({
		status: { $ne: "deleted" },
		userId: user.id,
	}).exec();
	const busy = owned.filter((server) =>
		DELETION_BUSY_STATUSES.includes(server.status)
	);
	if (busy.length > 0) {
		throw new ApiHttpError(
			409,
			"servers_busy",
			"Wait until your servers finish their current infrastructure job, then retry",
			{ serverIds: busy.map((server) => server._id.toString()) }
		);
	}
	const now = options.now ?? new Date();
	try {
		await AccountDeletion.create({
			email: user.email.trim().toLowerCase(),
			purgeAt: accountPurgeAt(now),
			reason: input.reason?.trim() || null,
			requestedAt: now,
			status: "scheduled",
			userId: user.id,
		});
	} catch (error) {
		// A concurrent request won the unique "scheduled" slot.
		if ((error as { code?: number }).code !== 11_000) {
			throw error;
		}
		return await accountDeletionStatus(user.id);
	}
	for (const server of owned) {
		await teardownServer(deps, server, user.id);
	}
	await removeAccountAccess(deps, user, options.keepSessionId ?? null);
	log.info("account deletion scheduled", {
		servers: owned.length,
		userId: user.id,
	});
	return await accountDeletionStatus(user.id);
}

async function teardownServer(
	deps: AccountPurgeDeps,
	server: GameServerDoc,
	userId: string
): Promise<void> {
	try {
		await requestServerDeletion(
			deps,
			server,
			userId,
			"Server deleted with its owner's account"
		);
	} catch (error) {
		// The purge waits for the teardown; `retryStuckTeardowns` retries it
		// on the next maintenance tick.
		log.error("server teardown for account deletion failed", {
			error: errorMessage(error),
			serverId: server._id.toString(),
		});
	}
}

/** Everything that lets the account act, apart from signing in. */
async function removeAccountAccess(
	deps: AccountDeletionDeps,
	user: DeletingUser,
	keepSessionId: string | null
): Promise<void> {
	const memberships = await ServerMember.find({ userId: user.id })
		.select({ serverId: 1 })
		.lean()
		.exec();
	await ServerMember.deleteMany({ userId: user.id }).exec();
	for (const membership of memberships) {
		deps.bus.publishAccess(membership.serverId.toString(), user.id, null);
	}
	await Promise.all([
		ServerInvite.deleteMany({
			$or: [{ invitedBy: user.id }, { email: user.email.toLowerCase() }],
			status: "pending",
		}).exec(),
		NotificationChannel.deleteMany({
			$or: [{ createdBy: user.id }, { ownerId: user.id }],
		}).exec(),
	]);
	await deps.sftp.remove(user.id).catch(() => undefined);
	for (const key of await deps.apiKeys.list(user.id).catch(() => [])) {
		await deps.apiKeys.remove(user.id, key.id).catch(() => undefined);
		deps.bus.publishKeyChange(key.id);
	}
	if (isObjectIdString(user.id)) {
		await mongoose.connection.collection("session").deleteMany({
			userId: toObjectId(user.id),
			...(keepSessionId && isObjectIdString(keepSessionId)
				? { _id: { $ne: toObjectId(keepSessionId) } }
				: {}),
		});
	}
}

/** `DELETE /api/account/deletion`: cancel within the grace period. */
export async function cancelAccountDeletion(
	userId: string,
	now = new Date()
): Promise<AccountDeletionStatusDto> {
	const result = await AccountDeletion.updateOne(
		{ purgeAt: { $gt: now }, status: "scheduled", userId },
		{ $set: { canceledAt: now, status: "canceled" } }
	).exec();
	if (result.modifiedCount === 0 && (await scheduledFor(userId))) {
		throw conflict(
			"The grace period is over; the account is being purged",
			"invalid_state"
		);
	}
	return noneStatus();
}

/** A failed destroy is retried at most this often (per server). */
export const TEARDOWN_RETRY_MS = 60 * 60_000;
/** Statuses with an infrastructure job in flight: left alone by the retry. */
const TEARDOWN_IN_FLIGHT: readonly ServerStatus[] = [
	"provisioning",
	"waking",
	"hibernating",
];

export type AccountPurgeDeps = Pick<
	AppDeps,
	"billing" | "bus" | "queue" | "store"
>;

/**
 * Re-run the teardown of a scheduled deletion's servers that are stuck:
 * a first teardown that threw (the server was never marked for deletion)
 * is retried at once; a server whose destroy failed for good ("error", or
 * "deleting" without a destroy job) at most every `TEARDOWN_RETRY_MS`.
 * Returns the number of servers retried.
 */
export async function retryStuckTeardowns(
	deps: AccountPurgeDeps,
	userId: string,
	now = new Date()
): Promise<number> {
	const servers = await GameServer.find({
		status: { $nin: ["deleted", ...TEARDOWN_IN_FLIGHT] },
		userId,
	}).exec();
	let retried = 0;
	for (const server of servers) {
		const serverId = server._id.toString();
		if (await deps.queue.hasPendingJob(serverId)) {
			continue;
		}
		const neverMarked = server.desiredState !== "deleted";
		const { updatedAt } = server as { updatedAt?: Date };
		const recent =
			updatedAt instanceof Date &&
			now.getTime() - updatedAt.getTime() < TEARDOWN_RETRY_MS;
		if (!neverMarked && recent) {
			continue;
		}
		retried += 1;
		if (server.status === "deleting") {
			// requestServerDeletion is a no-op while "deleting": re-queue the
			// destroy whose job is gone (exhausted, canceled).
			await deps.store.update(serverId, {
				$set: { statusMessage: "Deletion retried" },
			});
			await deps.queue.enqueue(serverId, "destroy", { maxAttempts: 5 });
			continue;
		}
		await teardownServer(deps, server, userId);
	}
	return retried;
}

/**
 * Purge the account data of deletions whose grace period ended and whose
 * servers are all torn down (a server still deleting postpones the purge
 * to the next sweep). Stuck teardowns of every scheduled deletion are
 * retried first. Returns the number of accounts purged.
 */
export async function purgeDueAccountDeletions(
	deps: AccountPurgeDeps,
	now = new Date()
): Promise<number> {
	const scheduled = await AccountDeletion.find({ status: "scheduled" })
		.select({ userId: 1 })
		.lean()
		.exec();
	for (const deletion of scheduled) {
		await retryStuckTeardowns(deps, deletion.userId, now).catch((error) =>
			log.error("retrying account teardowns failed", {
				error: errorMessage(error),
				userId: deletion.userId,
			})
		);
	}
	const due = await AccountDeletion.find({
		purgeAt: { $lte: now },
		status: "scheduled",
	})
		.limit(PURGE_BATCH)
		.lean<(AccountDeletionFields & { _id: mongoose.Types.ObjectId })[]>()
		.exec();
	let purged = 0;
	for (const deletion of due) {
		if ((await pendingTeardowns(deletion.userId)) > 0) {
			if (!deletion.teardownStalledAt) {
				// Once per deletion: an operator has to look at it.
				log.error("account purge is overdue: server teardowns pending", {
					purgeAt: deletion.purgeAt.toISOString(),
					userId: deletion.userId,
				});
				await AccountDeletion.updateOne(
					{ _id: deletion._id },
					{ $set: { teardownStalledAt: now } }
				).exec();
			}
			continue;
		}
		try {
			await purgeAccount(deps.billing.polar, deletion.userId, deletion.email);
			// The erasure record keeps no link to the user (shared contract).
			await AccountDeletion.updateOne(
				{ _id: deletion._id },
				{
					$set: {
						email: null,
						purgedAt: now,
						status: "purged",
						userId: PURGED_USER_ID,
					},
				}
			).exec();
			purged += 1;
		} catch (error) {
			log.error("account purge failed", {
				error: errorMessage(error),
				userId: deletion.userId,
			});
		}
	}
	return purged;
}

/** `AccountDeletion.userId` of a purged account (like `TrialClaim`). */
export const PURGED_USER_ID = "deleted";

const SFTP_LOGIN_MESSAGE = "SFTP login";
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function escapeRegExp(text: string): string {
	return text.replace(REGEX_SPECIAL, "\\$&");
}

function polarStatus(error: unknown): number | null {
	const status = (error as { statusCode?: unknown } | null)?.statusCode;
	return typeof status === "number" ? status : null;
}

const HTTP_NOT_FOUND = 404;

/**
 * Delete (and anonymize) the user's Polar customer: Polar cancels its
 * subscriptions and revokes its benefits, covering any revoke that failed
 * during the teardown. 404 = already gone; any other failure aborts the
 * purge before local data is touched, so the next sweep retries it.
 */
async function deletePolarCustomer(
	polar: PolarClient | null,
	userId: string
): Promise<void> {
	if (!polar) {
		return;
	}
	try {
		await polar.customers.deleteExternal({
			anonymize: true,
			externalId: userId,
		});
	} catch (error) {
		if (polarStatus(error) !== HTTP_NOT_FOUND) {
			throw error;
		}
	}
}

/**
 * Remove the user's email and SFTP addresses from activity entries:
 * their own SFTP logins lose the address, and entries on other owners'
 * servers that name the email ("Invited bob@x.com") get the placeholder.
 */
async function redactActivity(
	userId: string,
	email: string | null
): Promise<void> {
	await ActivityLog.updateMany(
		{ type: "sftp.login", userId },
		{
			$set: { message: SFTP_LOGIN_MESSAGE },
			$unset: { "metadata.remoteIp": "" },
		}
	).exec();
	await ActivityLog.updateMany(
		{ "metadata.memberUserId": userId },
		{ $unset: { "metadata.memberUserId": "" } }
	).exec();
	if (!email) {
		return;
	}
	const pattern = new RegExp(escapeRegExp(email), "gi");
	const named = await ActivityLog.find({
		message: { $options: "i", $regex: escapeRegExp(email) },
	})
		.select({ message: 1 })
		.lean()
		.exec();
	if (named.length === 0) {
		return;
	}
	await ActivityLog.bulkWrite(
		named.map((entry) => ({
			updateOne: {
				filter: { _id: entry._id },
				update: {
					$set: {
						message: entry.message.replace(pattern, DELETED_USER_NAME),
					},
				},
			},
		}))
	);
}

/**
 * Delete the user and its personal data; activity entries are kept for
 * the other members of shared servers but anonymized (`userId: null`,
 * actor {@link DELETED_USER_NAME}, no email or SFTP address).
 */
async function purgeAccount(
	polar: PolarClient | null,
	userId: string,
	email: string | null
): Promise<void> {
	await deletePolarCustomer(polar, userId);
	const db = mongoose.connection;
	const servers = await GameServer.find({ userId })
		.select({ _id: 1 })
		.lean()
		.exec();
	const serverIds = servers.map((server) => server._id);
	await redactActivity(userId, email);
	await ActivityLog.updateMany(
		{ userId },
		{
			$set: {
				actorType: "system",
				keyId: null,
				"metadata.actorName": DELETED_USER_NAME,
				userId: null,
			},
		}
	).exec();
	await Promise.all([
		ActivityLog.deleteMany({ serverId: { $in: serverIds } }).exec(),
		// v7 P1: crash incidents go with the server (not exported: server data).
		CrashIncident.deleteMany({ serverId: { $in: serverIds } }).exec(),
		GameServer.deleteMany({ status: "deleted", userId }).exec(),
		TrialAccount.deleteMany({ userId }).exec(),
		// The canonical email stays (one trial per inbox), unlinked from the user.
		TrialClaim.updateMany({ userId }, { $set: { userId: "deleted" } }).exec(),
		UsageRecord.deleteMany({ userId }).exec(),
		UsageMinimum.deleteMany({ userId }).exec(),
		SftpCredential.deleteMany({ userId }).exec(),
		ServerMember.deleteMany({ userId }).exec(),
		// Every invite naming the user, whatever its status.
		ServerInvite.deleteMany({
			$or: [{ acceptedBy: userId }, ...(email ? [{ email }] : [])],
		}).exec(),
		...(email
			? [
					WaitlistEntry.deleteMany({ email }).exec(),
					// Better Auth verification tokens (identifier = email or contains it).
					db.collection("verification").deleteMany({
						$or: [
							{ identifier: email },
							{ identifier: { $options: "i", $regex: escapeRegExp(email) } },
							{ value: userId },
						],
					}),
				]
			: []),
	]);
	if (isObjectIdString(userId)) {
		const id = toObjectId(userId);
		await Promise.all([
			db.collection("session").deleteMany({ userId: id }),
			db.collection("account").deleteMany({ userId: id }),
			db.collection("apikey").deleteMany({ userId }),
			db.collection("apikey").deleteMany({ referenceId: userId }),
			db.collection("user").deleteOne({ _id: id }),
		]);
	}
	log.info("account purged", { servers: serverIds.length, userId });
}
