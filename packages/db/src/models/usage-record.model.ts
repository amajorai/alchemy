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
	/** Plan at the time the bucket was opened (for usage events). */
	planId: string | null;
	/** When the bucket's latest increment was successfully ingested into Polar. */
	reportedAt: Date | null;
	/** Minutes already ingested into Polar; the rest is (re)sent on the next tick. */
	reportedMinutesHibernated: number;
	reportedMinutesRunning: number;
	serverId: Types.ObjectId;
	userId: string;
}

const usageRecordSchema = new Schema<UsageRecordFields>(
	{
		minutesHibernated: { default: 0, type: Number },
		minutesRunning: { default: 0, type: Number },
		periodStart: { required: true, type: Date },
		planId: { default: null, type: String },
		reportedAt: { default: null, type: Date },
		reportedMinutesHibernated: { default: 0, type: Number },
		reportedMinutesRunning: { default: 0, type: Number },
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
