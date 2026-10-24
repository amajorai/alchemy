import type { WaitlistReason } from "@alchemy/shared/availability";
import type { GameId } from "@alchemy/shared/games";
import type { LocationId, PlanId } from "@alchemy/shared/plans";
import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * v5 B3/M5: an email waiting for a sold-out plan or a coming-soon region.
 * One entry per email × location × plan (`planId` null = the whole
 * region); joining again only refreshes it. Entries are deleted
 * `WAITLIST_RETENTION_DAYS` after they were notified, and with the
 * account of the same email when it is purged.
 */
export interface WaitlistEntryFields {
	createdAt: Date;
	/** Lower-cased, trimmed. */
	email: string;
	gameId: GameId | null;
	location: LocationId;
	/** Set once the entry was told the plan/region opened. */
	notifiedAt: Date | null;
	planId: PlanId | null;
	reason: WaitlistReason;
	updatedAt: Date;
}

const waitlistEntrySchema = new Schema<WaitlistEntryFields>(
	{
		email: { required: true, type: String },
		gameId: { default: null, type: String },
		location: { required: true, type: String },
		notifiedAt: { default: null, type: Date },
		planId: { default: null, type: String },
		reason: { required: true, type: String },
	},
	{ collection: "waitlist_entries", timestamps: true }
);

// Key order matters (equality first): biome's useSortedKeys is off here.
/** Dedupe: one entry per email × location × plan (null plan = region). */
waitlistEntrySchema.index(
	{ email: 1, location: 1, planId: 1 },
	{ name: "email_location_plan_unique", unique: true }
);
/** Operator counts and notification sweeps per location / plan. */
waitlistEntrySchema.index({ location: 1, planId: 1, createdAt: -1 });

export const WaitlistEntry: Model<WaitlistEntryFields> =
	(mongoose.models.WaitlistEntry as Model<WaitlistEntryFields> | undefined) ??
	mongoose.model<WaitlistEntryFields>("WaitlistEntry", waitlistEntrySchema);
