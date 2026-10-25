import { randomBytes } from "node:crypto";

import { toNotificationChannelDto } from "@alchemy/db/dto";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	NotificationChannel,
	type NotificationChannelFields,
} from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import {
	isValidNotificationTarget,
	MAX_NOTIFICATION_CHANNELS_PER_SERVER,
	NOTIFICATION_TARGET_MAX_CHARS,
	NotificationChannelInputSchema,
	type NotificationKind,
	UpdateNotificationChannelInputSchema,
	WEBHOOK_SECRET_PREFIX,
} from "@alchemy/shared/notifications";
import { Hono } from "hono";
import type { Types } from "mongoose";
import { z } from "zod";

import {
	badRequest,
	conflict,
	forbidden,
	notFound,
	tooManyRequests,
} from "../lib/errors";
import { readJson } from "../lib/validate";
import type { Notifier } from "../notifications/notifier";
import { serverFor } from "../services/access";
import { logActivity } from "../services/activity";
import { requireUser } from "../services/session";
import type { AppDeps, AppEnv } from "../types";

const WEBHOOK_SECRET_BYTES = 24;

type ChannelLean = NotificationChannelFields & { _id: Types.ObjectId };

/**
 * Notification channels of a server (v3 F1) [settings]. Targets are
 * encrypted at rest and never returned; webhook signing secrets are shown
 * once, on create.
 */
/** `$set` fields for toggling a channel. */
function enabledUpdate(
	channel: Pick<ChannelLean, "disabledReason">,
	enabled: boolean,
	actorId: string
): Record<string, unknown> {
	if (!enabled) {
		return { enabled };
	}
	// Re-enabling starts over (and clears an auto-disable).
	return {
		disabledReason: null,
		enabled,
		failCount: 0,
		// Turning a revoked member's channel back on adopts it.
		...(channel.disabledReason === "creator_lost_permission"
			? { createdBy: actorId }
			: {}),
	};
}

/** An http(s) URL with a host (the e2e seam's local sink is plain http). */
function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			(url.protocol === "http:" || url.protocol === "https:") &&
			url.hostname.length > 0
		);
	} catch {
		return false;
	}
}

/**
 * Whether `target` is valid for `kind`. With the e2e seam
 * NOTIFY_ALLOW_PRIVATE_HOSTS (refused in production by the config) a
 * webhook or (v6) Slack channel may also be any plain http(s) URL (a
 * local fake); otherwise the shared contract (https only, Slack only on
 * hooks.slack.com).
 */
export function validChannelTarget(
	kind: NotificationKind,
	target: string,
	allowPrivateHosts: boolean
): boolean {
	if (isValidNotificationTarget(kind, target)) {
		return true;
	}
	return (
		allowPrivateHosts &&
		(kind === "webhook" || kind === "slack") &&
		target.length <= NOTIFICATION_TARGET_MAX_CHARS &&
		isHttpUrl(target)
	);
}

export function createNotificationRoutes(deps: AppDeps) {
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));
	const allowPrivateHosts =
		deps.config.e2e.allowPrivateHosts && deps.config.nodeEnv !== "production";
	// The shared schema's target check (https only), re-run below with the seam.
	const channelInputSchema = z
		.object(NotificationChannelInputSchema.shape)
		.superRefine((input, ctx) => {
			if (!validChannelTarget(input.kind, input.target, allowPrivateHosts)) {
				ctx.addIssue({
					code: "custom",
					message: `Not a valid ${input.kind} target`,
					path: ["target"],
				});
			}
		});

	const notifier = (): Notifier => {
		if (!deps.notifier) {
			throw conflict(
				"Notifications are not available on this server",
				"notifications_disabled"
			);
		}
		return deps.notifier;
	};
	const dto = (channel: ChannelLean) =>
		toNotificationChannelDto(channel, notifier().targetPreview(channel));

	/** Kinds the deployment can deliver; URLs must not point at private hosts. */
	const assertDeliverable = async (kind: string, target: string) => {
		if (
			kind === "email" &&
			!deps.email &&
			deps.config.nodeEnv === "production"
		) {
			throw badRequest(
				"Email notifications are not configured on this platform"
			);
		}
		if (kind === "discord" || kind === "webhook") {
			try {
				await notifier().assertPublicDestination(target);
			} catch (error) {
				throw badRequest(
					error instanceof Error ? error.message : "Invalid destination",
					[{ message: "Must be a public https URL", path: "target" }]
				);
			}
		}
	};

	const loadChannel = async (serverId: string, channelId: string) => {
		if (!isObjectIdString(channelId)) {
			throw notFound("Notification channel not found");
		}
		const channel = await NotificationChannel.findOne({
			_id: toObjectId(channelId),
			serverId: toObjectId(serverId),
		})
			.lean<ChannelLean>()
			.exec();
		if (!channel) {
			throw notFound("Notification channel not found");
		}
		return channel;
	};

	app.get("/:id/notifications", async (c) => {
		const { serverId } = await serverFor(c, "settings");
		notifier();
		const channels = await NotificationChannel.find({
			serverId: toObjectId(serverId),
		})
			.sort({ createdAt: 1 })
			.lean<ChannelLean[]>()
			.exec();
		return c.json({ channels: channels.map((channel) => dto(channel)) });
	});

	app.post("/:id/notifications", async (c) => {
		const { user } = c.var;
		const { server, serverId } = await serverFor(c, "settings");
		const box = notifier();
		const input = await readJson(c, channelInputSchema);
		const count = await NotificationChannel.countDocuments({
			serverId: toObjectId(serverId),
		}).exec();
		if (count >= MAX_NOTIFICATION_CHANNELS_PER_SERVER) {
			throw forbidden(
				`A server can have at most ${MAX_NOTIFICATION_CHANNELS_PER_SERVER} notification channels`
			);
		}
		await assertDeliverable(input.kind, input.target);
		const signingSecret =
			input.kind === "webhook"
				? `${WEBHOOK_SECRET_PREFIX}${randomBytes(WEBHOOK_SECRET_BYTES).toString("base64url")}`
				: null;
		const created = await NotificationChannel.create({
			createdBy: user.id,
			enabled: input.enabled,
			events: input.events,
			kind: input.kind,
			name: input.name ?? null,
			ownerId: server.userId,
			secret: signingSecret ? box.seal(signingSecret) : null,
			serverId: toObjectId(serverId),
			target: box.seal(input.target),
		});
		const channel = created.toObject() as ChannelLean;
		await logActivity({
			message: `Added a ${input.kind} notification channel`,
			metadata: { channelId: channel._id.toString(), events: input.events },
			serverId,
			type: "notifications.created",
			userId: user.id,
		});
		return c.json({ channel: dto(channel), signingSecret }, 201);
	});

	app.patch("/:id/notifications/:nid", async (c) => {
		const { user } = c.var;
		const { serverId } = await serverFor(c, "settings");
		const box = notifier();
		const channel = await loadChannel(serverId, c.req.param("nid"));
		const input = await readJson(c, UpdateNotificationChannelInputSchema);
		const set: Record<string, unknown> = {};
		if (input.target !== undefined) {
			if (!validChannelTarget(channel.kind, input.target, allowPrivateHosts)) {
				throw badRequest(`Not a valid ${channel.kind} target`, [
					{ message: `Not a valid ${channel.kind} target`, path: "target" },
				]);
			}
			await assertDeliverable(channel.kind, input.target);
			set.target = box.seal(input.target);
		}
		if (input.events !== undefined) {
			set.events = input.events;
		}
		if (input.name !== undefined) {
			set.name = input.name;
		}
		if (input.enabled !== undefined) {
			Object.assign(set, enabledUpdate(channel, input.enabled, user.id));
		}
		const updated = await NotificationChannel.findOneAndUpdate(
			{ _id: channel._id },
			{ $set: set },
			{ returnDocument: "after" }
		)
			.lean<ChannelLean>()
			.exec();
		if (!updated) {
			throw notFound("Notification channel not found");
		}
		if (input.enabled === false) {
			await NotificationOutbox.updateMany(
				{ channelId: channel._id, status: "pending" },
				{ $set: { lastError: "The channel was disabled", status: "failed" } }
			).exec();
		}
		await logActivity({
			message: `Updated a ${channel.kind} notification channel`,
			metadata: {
				changed: Object.keys(set),
				channelId: channel._id.toString(),
			},
			serverId,
			type: "notifications.updated",
			userId: user.id,
		});
		return c.json(dto(updated));
	});

	app.delete("/:id/notifications/:nid", async (c) => {
		const { user } = c.var;
		const { serverId } = await serverFor(c, "settings");
		notifier();
		const channel = await loadChannel(serverId, c.req.param("nid"));
		await NotificationChannel.deleteOne({ _id: channel._id }).exec();
		await NotificationOutbox.updateMany(
			{ channelId: channel._id, status: "pending" },
			{ $set: { lastError: "The channel was deleted", status: "failed" } }
		).exec();
		await logActivity({
			message: `Removed a ${channel.kind} notification channel`,
			metadata: { channelId: channel._id.toString() },
			serverId,
			type: "notifications.deleted",
			userId: user.id,
		});
		return c.json({ ok: true });
	});

	app.post("/:id/notifications/:nid/test", async (c) => {
		const { user } = c.var;
		const { server, serverId } = await serverFor(c, "settings");
		const wait = deps.limits.notificationTests.take(user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const channel = await loadChannel(serverId, c.req.param("nid"));
		const result = await notifier().sendTest(channel, {
			id: serverId,
			name: server.name,
		});
		return c.json(result);
	});

	return app;
}
