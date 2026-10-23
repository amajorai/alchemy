import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

/** Activity entries expire after 90 days. */
export const ACTIVITY_TTL_SECONDS = 90 * 24 * 60 * 60;

export interface ActivityLogFields {
	createdAt: Date;
	message: string;
	metadata: Record<string, unknown>;
	serverId: Types.ObjectId;
	/** Dotted event type, e.g. "power.start", "files.write", "provision.deploy". */
	type: string;
	/** Acting user; null for system actions (provisioner, billing, auto-hibernate). */
	userId: string | null;
}

const activityLogSchema = new Schema<ActivityLogFields>(
	{
		createdAt: { default: Date.now, type: Date },
		message: { required: true, type: String },
		metadata: { default: () => ({}), type: Schema.Types.Mixed },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		type: { required: true, type: String },
		userId: { default: null, type: String },
	},
	{ collection: "activity_log", minimize: false }
);

activityLogSchema.index({ createdAt: -1, serverId: 1 });
activityLogSchema.index(
	{ createdAt: 1 },
	{ expireAfterSeconds: ACTIVITY_TTL_SECONDS }
);

export type ActivityLogDoc = HydratedDocument<ActivityLogFields>;

export const ActivityLog: Model<ActivityLogFields> =
	(mongoose.models.ActivityLog as Model<ActivityLogFields> | undefined) ??
	mongoose.model<ActivityLogFields>("ActivityLog", activityLogSchema);
