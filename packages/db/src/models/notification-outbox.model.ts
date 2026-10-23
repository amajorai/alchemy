import type { NotificationPayload } from "@alchemy/shared/notifications";
import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export const NOTIFICATION_OUTBOX_STATUSES = [
	"pending",
	"sent",
	/** Gave up: max attempts reached, or the channel was disabled / deleted. */
	"failed",
] as const;
export type NotificationOutboxStatus =
	(typeof NOTIFICATION_OUTBOX_STATUSES)[number];

/** Outbox entries are kept this long (any status), then removed. */
export const NOTIFICATION_OUTBOX_TTL_SECONDS = 7 * 24 * 60 * 60;

/** One notification to deliver to one channel (v3 F1). */
export interface NotificationOutboxFields {
	attempts: number;
	channelId: Types.ObjectId;
	createdAt: Date;
	lastError: string | null;
	/** Delivery lease of the instance sending it (null when idle). */
	lockedBy: string | null;
	lockedUntil: Date | null;
	nextAttemptAt: Date;
	/** The rendered webhook body; its `id` equals this document's id. */
	payload: NotificationPayload;
	sentAt: Date | null;
	serverId: Types.ObjectId | null;
	status: NotificationOutboxStatus;
}

const notificationOutboxSchema = new Schema<NotificationOutboxFields>(
	{
		attempts: { default: 0, type: Number },
		channelId: {
			ref: "NotificationChannel",
			required: true,
			type: Schema.Types.ObjectId,
		},
		createdAt: { default: Date.now, type: Date },
		lastError: { default: null, type: String },
		lockedBy: { default: null, type: String },
		lockedUntil: { default: null, type: Date },
		nextAttemptAt: { default: Date.now, type: Date },
		payload: { required: true, type: Schema.Types.Mixed },
		sentAt: { default: null, type: Date },
		serverId: { default: null, ref: "GameServer", type: Schema.Types.ObjectId },
		status: {
			default: "pending",
			enum: NOTIFICATION_OUTBOX_STATUSES,
			type: String,
		},
	},
	{ collection: "notification_outbox", minimize: false }
);

/** Delivery loop: pending entries whose backoff elapsed. */
notificationOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
/** Pending entries of a channel (canceled when it is disabled / deleted). */
notificationOutboxSchema.index({ channelId: 1, status: 1 });
notificationOutboxSchema.index(
	{ createdAt: 1 },
	{ expireAfterSeconds: NOTIFICATION_OUTBOX_TTL_SECONDS }
);

export type NotificationOutboxDoc = HydratedDocument<NotificationOutboxFields>;

export const NotificationOutbox: Model<NotificationOutboxFields> =
	(mongoose.models.NotificationOutbox as
		| Model<NotificationOutboxFields>
		| undefined) ??
	mongoose.model<NotificationOutboxFields>(
		"NotificationOutbox",
		notificationOutboxSchema
	);
