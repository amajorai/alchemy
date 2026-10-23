import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

/** An accepted collaborator of a game server (F5). The owner is never a row. */
export interface ServerMemberFields {
	createdAt: Date;
	/** User id of the owner who sent the accepted invite. */
	invitedBy: string;
	/** Granted permissions (normalized with `normalizePermissions`). */
	permissions: string[];
	serverId: Types.ObjectId;
	updatedAt: Date;
	userId: string;
}

const serverMemberSchema = new Schema<ServerMemberFields>(
	{
		invitedBy: { required: true, type: String },
		permissions: { default: () => [], type: [String] },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		userId: { required: true, type: String },
	},
	{ collection: "server_member", timestamps: true }
);

serverMemberSchema.index({ serverId: 1, userId: 1 }, { unique: true });
serverMemberSchema.index({ userId: 1 });

export type ServerMemberDoc = HydratedDocument<ServerMemberFields>;

export const ServerMember: Model<ServerMemberFields> =
	(mongoose.models.ServerMember as Model<ServerMemberFields> | undefined) ??
	mongoose.model<ServerMemberFields>("ServerMember", serverMemberSchema);
