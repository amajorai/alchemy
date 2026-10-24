import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * Free-trial balance of a user (v4 F10). Kept next to Better Auth's `user`
 * collection (not in it) so the auth plugins never see or update it.
 * Created lazily with `TRIAL.freeHours`.
 */
export interface TrialAccountFields {
	createdAt: Date;
	/** Remaining free running minutes (shared by the user's trial servers). */
	freeMinutesRemaining: number;
	/** When `trial.hours_low` was last sent (once per balance drop). */
	lowHoursNotifiedAt: Date | null;
	/** The user's live trial server; null when none. */
	trialServerId: string | null;
	updatedAt: Date;
	userId: string;
}

const trialAccountSchema = new Schema<TrialAccountFields>(
	{
		freeMinutesRemaining: { required: true, type: Number },
		lowHoursNotifiedAt: { default: null, type: Date },
		trialServerId: { default: null, type: String },
		userId: { required: true, type: String, unique: true },
	},
	{ collection: "trial_account", timestamps: true }
);

export const TrialAccount: Model<TrialAccountFields> =
	(mongoose.models.TrialAccount as Model<TrialAccountFields> | undefined) ??
	mongoose.model<TrialAccountFields>("TrialAccount", trialAccountSchema);
