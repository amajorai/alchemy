import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

export const ACCOUNT_DELETION_STATUSES = [
	/** Requested; servers are being torn down; purged at `purgeAt`. */
	"scheduled",
	/** The owner canceled within the grace period. */
	"canceled",
	/** The account data was purged. */
	"purged",
] as const;
export type AccountDeletionStatus = (typeof ACCOUNT_DELETION_STATUSES)[number];

/**
 * v5 H7: an account deletion request (one live request per user). Kept
 * after the purge without the email or the user id (`userId: "deleted"`;
 * only the reason and dates) as the record that the erasure happened.
 */
export interface AccountDeletionFields {
	canceledAt: Date | null;
	createdAt: Date;
	/** Account email at request time; cleared by the purge. */
	email: string | null;
	purgeAt: Date;
	purgedAt: Date | null;
	reason: string | null;
	requestedAt: Date;
	status: AccountDeletionStatus;
	/** Set once the purge is overdue with server teardowns pending (operator alert sent). */
	teardownStalledAt?: Date | null;
	updatedAt: Date;
	userId: string;
}

const accountDeletionSchema = new Schema<AccountDeletionFields>(
	{
		canceledAt: { default: null, type: Date },
		email: { default: null, type: String },
		purgeAt: { required: true, type: Date },
		purgedAt: { default: null, type: Date },
		reason: { default: null, type: String },
		requestedAt: { required: true, type: Date },
		status: {
			default: "scheduled",
			enum: ACCOUNT_DELETION_STATUSES,
			type: String,
		},
		teardownStalledAt: { default: null, type: Date },
		userId: { required: true, type: String },
	},
	{ collection: "account_deletions", timestamps: true }
);

// Key order matters (equality first): biome's useSortedKeys is off here.
/** At most one scheduled deletion per user. */
accountDeletionSchema.index(
	{ userId: 1 },
	{
		name: "scheduled_user_unique",
		partialFilterExpression: { status: "scheduled" },
		unique: true,
	}
);
/** The purge sweep: scheduled deletions that are due. */
accountDeletionSchema.index({ status: 1, purgeAt: 1 });

export const AccountDeletion: Model<AccountDeletionFields> =
	(mongoose.models.AccountDeletion as
		| Model<AccountDeletionFields>
		| undefined) ??
	mongoose.model<AccountDeletionFields>(
		"AccountDeletion",
		accountDeletionSchema
	);
