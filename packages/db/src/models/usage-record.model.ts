import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export interface UsageRecordFields {
	minutesHibernated: number;
	minutesRunning: number;
	/** Start of the hourly (UTC) bucket the minutes belong to. */
	periodStart: Date;
	/** When the bucket's latest increment was successfully ingested into Polar. */
	reportedAt: Date | null;
	serverId: Types.ObjectId;
	userId: string;
}

const usageRecordSchema = new Schema<UsageRecordFields>(
	{
		minutesHibernated: { default: 0, type: Number },
		minutesRunning: { default: 0, type: Number },
		periodStart: { required: true, type: Date },
		reportedAt: { default: null, type: Date },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		userId: { required: true, type: String },
	},
	{ collection: "usage_record" }
);

usageRecordSchema.index({ periodStart: 1, serverId: 1 }, { unique: true });
usageRecordSchema.index({ periodStart: -1, userId: 1 });

export type UsageRecordDoc = HydratedDocument<UsageRecordFields>;

export const UsageRecord: Model<UsageRecordFields> =
	(mongoose.models.UsageRecord as Model<UsageRecordFields> | undefined) ??
	mongoose.model<UsageRecordFields>("UsageRecord", usageRecordSchema);
