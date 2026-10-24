import mongoose from "mongoose";

const { Schema } = mongoose;
const { ObjectId } = Schema.Types;

const userSchema = new Schema(
	{
		_id: { auto: true, type: ObjectId },
		createdAt: { default: Date.now, required: true, type: Date },
		email: { required: true, type: String, unique: true },
		emailVerified: { default: false, required: true, type: Boolean },
		image: { type: String },
		name: { required: true, type: String },
		// v5 B6: legal consent (Better Auth additionalFields).
		termsAcceptedAt: { default: null, type: Date },
		termsVersion: { default: null, type: String },
		updatedAt: { default: Date.now, required: true, type: Date },
	},
	{ collection: "user" }
);

const sessionSchema = new Schema(
	{
		_id: { auto: true, type: ObjectId },
		createdAt: { default: Date.now, required: true, type: Date },
		expiresAt: { required: true, type: Date },
		ipAddress: { type: String },
		token: { required: true, type: String, unique: true },
		updatedAt: { default: Date.now, required: true, type: Date },
		userAgent: { type: String },
		userId: { ref: "User", required: true, type: ObjectId },
	},
	{ collection: "session" }
);
sessionSchema.index({ userId: 1 });
/** v3 H14: expired sessions are removed by MongoDB. */
sessionSchema.index(
	{ expiresAt: 1 },
	{ expireAfterSeconds: 0, name: "expiresAt_ttl" }
);

const accountSchema = new Schema(
	{
		_id: { auto: true, type: ObjectId },
		accessToken: { type: String },
		accessTokenExpiresAt: { type: Date },
		accountId: { required: true, type: String },
		createdAt: { default: Date.now, required: true, type: Date },
		idToken: { type: String },
		password: { type: String },
		providerId: { required: true, type: String },
		refreshToken: { type: String },
		refreshTokenExpiresAt: { type: Date },
		scope: { type: String },
		updatedAt: { default: Date.now, required: true, type: Date },
		userId: { ref: "User", required: true, type: ObjectId },
	},
	{ collection: "account" }
);
accountSchema.index({ accountId: 1, providerId: 1 }, { unique: true });
accountSchema.index({ userId: 1 });

const verificationSchema = new Schema(
	{
		_id: { auto: true, type: ObjectId },
		createdAt: { default: Date.now, required: true, type: Date },
		expiresAt: { required: true, type: Date },
		identifier: { required: true, type: String },
		updatedAt: { default: Date.now, required: true, type: Date },
		value: { required: true, type: String },
	},
	{ collection: "verification" }
);
verificationSchema.index({ identifier: 1 });
/** v3 H14: expired verification tokens are removed by MongoDB. */
verificationSchema.index(
	{ expiresAt: 1 },
	{ expireAfterSeconds: 0, name: "expiresAt_ttl" }
);

/** Reuse a compiled model (`bun --hot` re-executes modules in one process). */
function model(name: string, schema: mongoose.Schema) {
	return mongoose.models[name] ?? mongoose.model(name, schema);
}

/**
 * Better Auth collections (the MongoDB adapter writes them directly; these
 * models only declare their indexes, which `syncIndexes` builds).
 */
const User = model("User", userSchema);
const Session = model("Session", sessionSchema);
const Account = model("Account", accountSchema);
const Verification = model("Verification", verificationSchema);

export { Account, Session, User, Verification };
