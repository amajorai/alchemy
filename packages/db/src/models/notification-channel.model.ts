import type {
	NotificationEvent,
	NotificationKind,
} from "@alchemy/shared/notifications";
import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export const NOTIFICATION_DISABLED_REASONS = [
	"too_many_failures",
	// The creator was removed or lost `settings` (v3 H6 / F1).
	"creator_lost_permission",
] as const;
export type NotificationDisabledReason =
	(typeof NOTIFICATION_DISABLED_REASONS)[number];

/** A destination for a server's event notifications (v3 F1). */
export interface NotificationChannelFields {
	createdAt: Date;
	/** User who created the channel. */
	createdBy: string;
	/** Set when the channel was disabled automatically. */
	disabledReason: NotificationDisabledReason | null;
	enabled: boolean;
	events: NotificationEvent[];
	/** Consecutive failed delivery attempts; reset by a success or re-enabling. */
	failCount: number;
	kind: NotificationKind;
	lastDeliveredAt: Date | null;
	lastError: string | null;
	name: string | null;
	/** Owner of the server (receives the auto-disable email). */
	ownerId: string;
	/** Webhook signing secret, encrypted like `target`; null for other kinds. */
	secret: string | null;
	/** The server; null is reserved for account-wide channels (later). */
	serverId: Types.ObjectId | null;
	/** Webhook URL or email address, encrypted at rest (never returned). */
	target: string;
	updatedAt: Date;
}

const notificationChannelSchema = new Schema<NotificationChannelFields>(
	{
		createdBy: { required: true, type: String },
		disabledReason: {
			default: null,
			enum: [...NOTIFICATION_DISABLED_REASONS, null],
			type: String,
		},
		enabled: { default: true, type: Boolean },
		events: { default: () => [], type: [String] },
		failCount: { default: 0, type: Number },
		kind: { required: true, type: String },
		lastDeliveredAt: { default: null, type: Date },
		lastError: { default: null, type: String },
		name: { default: null, maxlength: 64, type: String },
		ownerId: { required: true, type: String },
		secret: { default: null, type: String },
		serverId: { default: null, ref: "GameServer", type: Schema.Types.ObjectId },
		target: { required: true, type: String },
	},
	{ collection: "notification_channel", timestamps: true }
);

/** A server's channels in creation order; the notifier's event lookup. */
notificationChannelSchema.index({ serverId: 1, createdAt: 1 });

export type NotificationChannelDoc =
	HydratedDocument<NotificationChannelFields>;

export const NotificationChannel: Model<NotificationChannelFields> =
	(mongoose.models.NotificationChannel as
		| Model<NotificationChannelFields>
		| undefined) ??
	mongoose.model<NotificationChannelFields>(
		"NotificationChannel",
		notificationChannelSchema
	);
