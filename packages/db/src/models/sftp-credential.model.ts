import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/** A user's SFTP password (v4 F9), stored as an argon2id hash. */
export interface SftpCredentialFields {
	createdAt: Date;
	lastUsedAt: Date | null;
	/** `Bun.password` argon2id hash; the password is shown once. */
	passwordHash: string;
	/** `<sftpId>` of every SFTP username of this user. */
	sftpId: string;
	updatedAt: Date;
	userId: string;
}

const sftpCredentialSchema = new Schema<SftpCredentialFields>(
	{
		lastUsedAt: { default: null, type: Date },
		passwordHash: { required: true, type: String },
		sftpId: { required: true, type: String, unique: true },
		userId: { required: true, type: String, unique: true },
	},
	{ collection: "sftp_credential", timestamps: true }
);

export const SftpCredential: Model<SftpCredentialFields> =
	(mongoose.models.SftpCredential as Model<SftpCredentialFields> | undefined) ??
	mongoose.model<SftpCredentialFields>("SftpCredential", sftpCredentialSchema);
