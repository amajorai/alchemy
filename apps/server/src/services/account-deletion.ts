import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	AccountDeletion,
	type AccountDeletionFields,
} from "@alchemy/db/models/account-deletion.model";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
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
	deps: AccountDeletionDeps,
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
		// The purge waits for the teardown; a failure is retried from there.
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

/**
 * Purge the account data of deletions whose grace period ended and whose
 * servers are all torn down (a server still deleting postpones the purge
 * to the next sweep). Returns the number of accounts purged.
 */
export async function purgeDueAccountDeletions(
	now = new Date()
): Promise<number> {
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
			log.warn("account purge waits for server teardowns", {
				userId: deletion.userId,
			});
			continue;
		}
		try {
			await purgeAccount(deletion.userId, deletion.email);
			await AccountDeletion.updateOne(
				{ _id: deletion._id },
				{ $set: { email: null, purgedAt: now, status: "purged" } }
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

/**
 * Delete the user and its personal data; activity entries are kept for
 * the other members of shared servers but anonymized (`userId: null`,
 * actor {@link DELETED_USER_NAME}).
 */
async function purgeAccount(
	userId: string,
	email: string | null
): Promise<void> {
	const db = mongoose.connection;
	const servers = await GameServer.find({ userId })
		.select({ _id: 1 })
		.lean()
		.exec();
	const serverIds = servers.map((server) => server._id);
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
		GameServer.deleteMany({ status: "deleted", userId }).exec(),
		TrialAccount.deleteMany({ userId }).exec(),
		// The canonical email stays (one trial per inbox), unlinked from the user.
		TrialClaim.updateMany({ userId }, { $set: { userId: "deleted" } }).exec(),
		UsageRecord.deleteMany({ userId }).exec(),
		UsageMinimum.deleteMany({ userId }).exec(),
		SftpCredential.deleteMany({ userId }).exec(),
		ServerMember.deleteMany({ userId }).exec(),
		...(email ? [WaitlistEntry.deleteMany({ email }).exec()] : []),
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
