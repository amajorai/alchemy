import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * A started free trial (v4 F10 hardening): one per canonical email address
 * (lower-cased, `+tag` stripped, Gmail dots folded), so new accounts on the
 * same inbox cannot start more trials. `ipPrefix` (IPv4 address or IPv6
 * /64) caps trials per network over a rolling window. Kept permanently;
 * nothing personal beyond the canonical address is stored.
 */
export interface TrialClaimFields {
	canonicalEmail: string;
	createdAt: Date;
	/** Client network at claim time; null when the address was unknown. */
	ipPrefix: string | null;
	userId: string;
}

const trialClaimSchema = new Schema<TrialClaimFields>(
	{
		canonicalEmail: { required: true, type: String },
		createdAt: { default: () => new Date(), required: true, type: Date },
		ipPrefix: { default: null, type: String },
		userId: { required: true, type: String },
	},
	{ collection: "trial_claims", versionKey: false }
);

trialClaimSchema.index(
	{ canonicalEmail: 1 },
	{ name: "canonical_email_unique", unique: true }
);
trialClaimSchema.index(
	{ ipPrefix: 1, createdAt: -1 },
	{
		name: "ip_prefix_recent",
		partialFilterExpression: { ipPrefix: { $type: "string" } },
	}
);

export const TrialClaim: Model<TrialClaimFields> =
	(mongoose.models.TrialClaim as Model<TrialClaimFields> | undefined) ??
	mongoose.model<TrialClaimFields>("TrialClaim", trialClaimSchema);
