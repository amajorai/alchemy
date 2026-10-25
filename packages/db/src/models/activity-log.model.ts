import type { ActorType } from "@alchemy/shared/api-keys";
import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

/** Activity entries expire after 90 days. */
export const ACTIVITY_TTL_SECONDS = 90 * 24 * 60 * 60;

export interface ActivityLogFields {
	/** v4 F3: who acted; absent on older entries (derived from `userId`). */
	actorType?: ActorType | null;
	createdAt: Date;
	/**
	 * v6 L8: client IP of the request (trusted-proxy aware). Unset after
	 * `ACTIVITY_IP_RETENTION_DAYS` by the retention sweep.
	 */
	ip?: string | null;
	/** v4 F3: the API key of an `api_key` action. */
	keyId?: string | null;
	message: string;
	metadata: Record<string, unknown>;
	/** The server acted on; null for account events (v6 L8, `account.*`). */
	serverId: Types.ObjectId | null;
	/** Dotted event type, e.g. "power.start", "files.write", "provision.deploy". */
	type: string;
	/** v6 L8: User-Agent of the request (at most 512 characters). */
	userAgent?: string | null;
	/** Acting user; null for system actions (provisioner, billing, auto-hibernate). */
	userId: string | null;
}

/** v6 L8: longest stored User-Agent. */
export const ACTIVITY_USER_AGENT_MAX_CHARS = 512;

const activityLogSchema = new Schema<ActivityLogFields>(
	{
		actorType: { default: null, type: String },
		createdAt: { default: Date.now, type: Date },
		ip: { type: String },
		keyId: { default: null, type: String },
		message: { required: true, type: String },
		metadata: { default: () => ({}), type: Schema.Types.Mixed },
		serverId: {
			default: null,
			ref: "GameServer",
			type: Schema.Types.ObjectId,
		},
		type: { required: true, type: String },
		userAgent: { type: String },
		userId: { default: null, type: String },
	},
	{ collection: "activity_log", minimize: false }
);

/** Per-server feed, newest first (key order matters, v3 H8). */
activityLogSchema.index({ serverId: 1, createdAt: -1 });
/** v6 L8: the account audit log (the caller's own actions and account events). */
activityLogSchema.index({ userId: 1, createdAt: -1 });
activityLogSchema.index(
	{ createdAt: 1 },
	{ expireAfterSeconds: ACTIVITY_TTL_SECONDS }
);

/** Pre-v3 index with alphabetised keys; dropped by `syncIndexes`. */
export const OBSOLETE_ACTIVITY_LOG_INDEXES = ["createdAt_-1_serverId_1"];

export type ActivityLogDoc = HydratedDocument<ActivityLogFields>;

export const ActivityLog: Model<ActivityLogFields> =
	(mongoose.models.ActivityLog as Model<ActivityLogFields> | undefined) ??
	mongoose.model<ActivityLogFields>("ActivityLog", activityLogSchema);
