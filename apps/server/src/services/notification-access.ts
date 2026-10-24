import { toObjectId } from "@alchemy/db/ids";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import { hasPermission, type ServerAccess } from "@alchemy/shared/permissions";

import { logActivity } from "./activity";

/**
 * A member was removed or lost `settings`: disable every enabled
 * notification channel they created on the server, so a former
 * collaborator stops receiving its events (they may hold a webhook's
 * signing secret, or the destination may be their own inbox). Pending
 * deliveries for those channels are failed and
 * `notifications.disabled_on_revoke` is logged. `access` is the member's
 * new access (null when removed). Returns the disabled channel ids.
 */
export async function disableChannelsOnRevoke(input: {
	access: ServerAccess | null;
	actorId: string;
	serverId: string;
	userId: string;
}): Promise<string[]> {
	if (input.access && hasPermission(input.access, "settings")) {
		return [];
	}
	const filter = {
		createdBy: input.userId,
		enabled: true,
		serverId: toObjectId(input.serverId),
	};
	const channels = await NotificationChannel.find(filter)
		.select({ _id: 1 })
		.lean()
		.exec();
	if (channels.length === 0) {
		return [];
	}
	const ids = channels.map((channel) => channel._id);
	await NotificationChannel.updateMany(
		{ ...filter, _id: { $in: ids } },
		{ $set: { disabledReason: "creator_lost_permission", enabled: false } }
	).exec();
	await NotificationOutbox.updateMany(
		{ channelId: { $in: ids }, status: "pending" },
		{
			$set: {
				lastError: "The channel's creator no longer has access",
				lockedBy: null,
				lockedUntil: null,
				status: "failed",
			},
		}
	).exec();
	const channelIds = ids.map((id) => id.toString());
	await logActivity({
		message: `Turned off ${channelIds.length} notification channel${channelIds.length === 1 ? "" : "s"} created by a member who no longer manages settings`,
		metadata: { channelIds, creatorId: input.userId },
		serverId: input.serverId,
		type: "notifications.disabled_on_revoke",
		userId: input.actorId,
	});
	return channelIds;
}
