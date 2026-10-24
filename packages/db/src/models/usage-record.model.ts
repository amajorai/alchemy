import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export const USAGE_RECORD_STATUSES = ["pending", "sent"] as const;
export type UsageRecordStatus = (typeof USAGE_RECORD_STATUSES)[number];

export interface UsageRecordFields {
	/**
	 * Ids of the meter advances already added to this bucket (the latest
	 * few), so replaying a pending advance never counts it twice (v3 H11).
	 */
	appliedMeters: string[];
	/** Failed ingest attempts since the last success (outbox backoff, F7b). */
	attempts: number;
	/**
	 * Cumulative totals frozen for the segment being ingested (null = none in
	 * flight). Retries resend exactly this segment (same event id, same
	 * minutes) until it is acknowledged; newer minutes wait for the next one.
	 */
	inflightMinutesHibernated: number | null;
	inflightMinutesRunning: number | null;
	/** v5 B2: frozen `minutesStaticIp` of the in-flight segment. */
	inflightMinutesStaticIp?: number | null;
	/** Last ingest error (kept on dead-lettered records). */
	lastError: string | null;
	minutesHibernated: number;
	minutesRunning: number;
	/** v5 B2: minutes the Static IP add-on (Floating IP) existed. */
	minutesStaticIp?: number;
	/** Earliest next ingest attempt; null = as soon as possible. */
	nextAttemptAt: Date | null;
	/** Start of the hourly (UTC) bucket the minutes belong to. */
	periodStart: Date;
	/** Plan the bucket's minutes are billed at (part of the bucket key). */
	planId: string | null;
	/**
	 * Event ids include the plan (buckets opened since plan-keyed buckets).
	 * Older records keep their original id format so resends still dedupe.
	 */
	planScopedIds: boolean;
	/** When the bucket's latest increment was successfully ingested into Polar. */
	reportedAt: Date | null;
	/** Minutes already ingested into Polar; the rest is (re)sent on the next tick. */
	reportedMinutesHibernated: number;
	reportedMinutesRunning: number;
	reportedMinutesStaticIp?: number;
	serverId: Types.ObjectId;
	/** "pending" while minutes are not (fully) ingested into Polar; set on every increment. */
	status: UsageRecordStatus;
	userId: string;
}

const usageRecordSchema = new Schema<UsageRecordFields>(
	{
		appliedMeters: { default: () => [], type: [String] },
		attempts: { default: 0, type: Number },
		inflightMinutesHibernated: { default: null, type: Number },
		inflightMinutesRunning: { default: null, type: Number },
		inflightMinutesStaticIp: { default: null, type: Number },
		lastError: { default: null, type: String },
		minutesHibernated: { default: 0, type: Number },
		minutesRunning: { default: 0, type: Number },
		minutesStaticIp: { default: 0, type: Number },
		nextAttemptAt: { default: null, type: Date },
		periodStart: { required: true, type: Date },
		planId: { default: null, type: String },
		planScopedIds: { default: false, type: Boolean },
		reportedAt: { default: null, type: Date },
		reportedMinutesHibernated: { default: 0, type: Number },
		reportedMinutesRunning: { default: 0, type: Number },
		reportedMinutesStaticIp: { default: 0, type: Number },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		status: { default: "pending", enum: USAGE_RECORD_STATUSES, type: String },
		userId: { required: true, type: String },
	},
	{ collection: "usage_record" }
);

/** One bucket per server, hour and plan (a mid-hour plan change opens a new one). */
usageRecordSchema.index(
	{ periodStart: 1, planId: 1, serverId: 1 },
	{ unique: true }
);
/** Per-user usage history (key order matters, v3 H8). */
usageRecordSchema.index({ userId: 1, periodStart: -1 });
/** Outbox drain: pending records whose backoff elapsed. */
usageRecordSchema.index({ status: 1, nextAttemptAt: 1 });

/**
 * Indexes replaced by the plan-keyed bucket index; dropped by `syncIndexes`
 * (the old unique {periodStart, serverId} would reject a second bucket).
 */
export const OBSOLETE_USAGE_RECORD_INDEXES = [
	"periodStart_1_serverId_1",
	// v3 H8: alphabetised compound keys, replaced by the orders above.
	"periodStart_-1_userId_1",
	"nextAttemptAt_1_status_1",
];

export type UsageRecordDoc = HydratedDocument<UsageRecordFields>;

export const UsageRecord: Model<UsageRecordFields> =
	(mongoose.models.UsageRecord as Model<UsageRecordFields> | undefined) ??
	mongoose.model<UsageRecordFields>("UsageRecord", usageRecordSchema);
