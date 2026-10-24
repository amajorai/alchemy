import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * v5: the usage-mode monthly minimum (`USAGE_MINIMUM_MONTHLY_CENTS`). One
 * row per user and UTC month whose metered usage was below the minimum;
 * the shortfall is ingested into Polar as a `gameserver.minimum` event
 * (outbox: `pending` until Polar acknowledged it).
 */
export interface UsageMinimumFields {
	attempts: number;
	createdAt: Date;
	lastError: string | null;
	/** Usage metered in the month, in USD cents. */
	meteredCents: number;
	/** `YYYY-MM` (UTC). */
	month: string;
	nextAttemptAt: Date | null;
	reportedAt: Date | null;
	/** Charged on top: minimum − metered, in USD cents. */
	shortfallCents: number;
	status: "pending" | "sent";
	userId: string;
}

const usageMinimumSchema = new Schema<UsageMinimumFields>(
	{
		attempts: { default: 0, type: Number },
		createdAt: { default: () => new Date(), type: Date },
		lastError: { default: null, type: String },
		meteredCents: { required: true, type: Number },
		month: { required: true, type: String },
		nextAttemptAt: { default: null, type: Date },
		reportedAt: { default: null, type: Date },
		shortfallCents: { required: true, type: Number },
		status: { default: "pending", enum: ["pending", "sent"], type: String },
		userId: { required: true, type: String },
	},
	{ collection: "usage_minimums", versionKey: false }
);

// Key order matters (equality first): biome's useSortedKeys is off here.
/** One shortfall per user and month (settling twice is a no-op). */
usageMinimumSchema.index(
	{ userId: 1, month: 1 },
	{ name: "user_month_unique", unique: true }
);
usageMinimumSchema.index({ status: 1, nextAttemptAt: 1 });

export const UsageMinimum: Model<UsageMinimumFields> =
	(mongoose.models.UsageMinimum as Model<UsageMinimumFields> | undefined) ??
	mongoose.model<UsageMinimumFields>("UsageMinimum", usageMinimumSchema);
