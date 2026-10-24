import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export const STORED_INVITE_STATUSES = [
	"pending",
	"accepted",
	"revoked",
] as const;
export type StoredInviteStatus = (typeof STORED_INVITE_STATUSES)[number];

/** Expired invites are pruned this long after `expiresAt` (TTL index). */
export const INVITE_PRUNE_AFTER_SECONDS = 30 * 24 * 60 * 60;

/**
 * An invitation to collaborate on a server (F5). Only the sha256 of the
 * token is stored. "expired" is derived (`expiresAt < now`), never stored.
 */
export interface ServerInviteFields {
	acceptedAt: Date | null;
	acceptedBy: string | null;
	createdAt: Date;
	/** Lowercased recipient address. */
	email: string;
	expiresAt: Date;
	/** User id of the owner who sent it. */
	invitedBy: string;
	permissions: string[];
	serverId: Types.ObjectId;
	status: StoredInviteStatus;
	/** sha256 hex of the token in the link. */
	tokenHash: string;
	updatedAt: Date;
}

const serverInviteSchema = new Schema<ServerInviteFields>(
	{
		acceptedAt: { default: null, type: Date },
		acceptedBy: { default: null, type: String },
		email: { lowercase: true, required: true, trim: true, type: String },
		expiresAt: { required: true, type: Date },
		invitedBy: { required: true, type: String },
		permissions: { default: () => [], type: [String] },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		status: {
			default: "pending",
			enum: STORED_INVITE_STATUSES,
			type: String,
		},
		tokenHash: { required: true, type: String },
	},
	{ collection: "server_invite", timestamps: true }
);

serverInviteSchema.index({ serverId: 1, status: 1 });
serverInviteSchema.index({ tokenHash: 1 }, { unique: true });
serverInviteSchema.index(
	{ expiresAt: 1 },
	{ expireAfterSeconds: INVITE_PRUNE_AFTER_SECONDS }
);

export type ServerInviteDoc = HydratedDocument<ServerInviteFields>;

export const ServerInvite: Model<ServerInviteFields> =
	(mongoose.models.ServerInvite as Model<ServerInviteFields> | undefined) ??
	mongoose.model<ServerInviteFields>("ServerInvite", serverInviteSchema);
