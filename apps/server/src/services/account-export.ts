import { toNotificationChannelDto } from "@alchemy/db/dto";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import {
	ACCOUNT_EXPORT_FORMAT_VERSION,
	type AccountExportDto,
	AccountExportDtoSchema,
} from "@alchemy/shared/api";
import { normalizePermissions } from "@alchemy/shared/permissions";
import mongoose from "mongoose";

import type { AppDeps, SessionUser } from "../types";
import { userConsent } from "./account-state";

/** Activity entries included per export (newest first). */
export const EXPORT_ACTIVITY_LIMIT = 5000;

interface UserRow {
	_id: mongoose.Types.ObjectId;
	createdAt?: Date;
}

function iso(date: Date | null | undefined): string | null {
	return date ? new Date(date).toISOString() : null;
}

/**
 * `GET /api/account/export` (v5 H7): everything stored about the caller,
 * parsed against `AccountExportDtoSchema` before it is sent. Secrets never
 * appear (variables are masked as in `GameServerDto`; API keys and channel
 * targets only as previews).
 */
export async function buildAccountExport(
	deps: Pick<AppDeps, "apiKeys" | "notifier" | "store" | "trial">,
	user: Pick<SessionUser, "email" | "emailVerified" | "id" | "name">,
	now = new Date()
): Promise<AccountExportDto> {
	const row = isObjectIdString(user.id)
		? await mongoose.connection
				.collection<UserRow>("user")
				.findOne({ _id: toObjectId(user.id) }, { projection: { createdAt: 1 } })
		: null;
	const consent = await userConsent(user.id);
	const servers = await GameServer.find({ userId: user.id })
		.sort({ createdAt: -1 })
		.exec();
	const ownedIds = servers.map((server) => server._id);
	const memberships = await ServerMember.find({ userId: user.id })
		.lean()
		.exec();
	const sharedServers = await GameServer.find({
		_id: { $in: memberships.map((member) => member.serverId) },
	})
		.select({ _id: 1, name: 1 })
		.lean()
		.exec();
	const sharedNames = new Map(
		sharedServers.map((server) => [server._id.toString(), server.name])
	);
	const activity = await ActivityLog.find({
		$or: [{ serverId: { $in: ownedIds } }, { userId: user.id }],
	})
		.sort({ createdAt: -1 })
		.limit(EXPORT_ACTIVITY_LIMIT)
		.lean()
		.exec();
	const channels = await NotificationChannel.find({
		$or: [{ createdBy: user.id }, { ownerId: user.id }],
	})
		.lean()
		.exec();
	const subscriptions = servers.flatMap((server) => {
		const { billing } = server;
		const entries: AccountExportDto["billing"]["subscriptions"] = [];
		for (const id of [
			billing?.subscriptionId,
			billing?.staticIpSubscriptionId,
		]) {
			if (id) {
				entries.push({
					currentPeriodEnd: iso(billing?.currentPeriodEnd),
					id,
					serverId: server._id.toString(),
					status: server.status,
				});
			}
		}
		return entries;
	});
	const customerId =
		servers.find((server) => server.billing?.polarCustomerId)?.billing
			?.polarCustomerId ?? null;
	const body: AccountExportDto = {
		account: {
			createdAt: iso(row?.createdAt) ?? new Date(0).toISOString(),
			email: user.email,
			emailVerified: Boolean(user.emailVerified),
			id: user.id,
			name: user.name,
			termsAcceptedAt: consent.termsAcceptedAt,
			termsVersion: consent.termsVersion,
		},
		activity: activity.map((entry) => ({
			actorType: entry.actorType ?? (entry.userId ? "user" : "system"),
			createdAt: new Date(entry.createdAt).toISOString(),
			id: entry._id.toString(),
			keyId: entry.keyId ?? null,
			message: entry.message,
			metadata: entry.metadata ?? {},
			// v6 L8: account events have no server ("" in this layout).
			serverId: entry.serverId?.toString() ?? "",
			type: entry.type,
			userId: entry.userId ?? null,
			// v6 L8: the caller's own entries and entries on servers they own.
			...(entry.ip ? { ip: entry.ip } : {}),
			...(entry.userAgent ? { userAgent: entry.userAgent } : {}),
		})),
		apiKeys: await deps.apiKeys.list(user.id).catch(() => []),
		billing: { customerId, subscriptions },
		exportedAt: now.toISOString(),
		formatVersion: ACCOUNT_EXPORT_FORMAT_VERSION,
		memberships: memberships.map((member) => ({
			permissions: normalizePermissions(member.permissions ?? []),
			role: "member" as const,
			serverId: member.serverId.toString(),
			serverName: sharedNames.get(member.serverId.toString()) ?? "",
		})),
		notificationChannels: channels.map((channel) =>
			toNotificationChannelDto(
				channel,
				deps.notifier?.targetPreview(channel) ?? channel.kind
			)
		),
		servers: servers.map((server) => deps.store.fullDto(server)),
		trial: await deps.trial.status(user),
	};
	return AccountExportDtoSchema.parse(body);
}
