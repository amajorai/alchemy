import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

/** A mod/plugin jar installed through the panel from Modrinth (F4). */
export interface InstalledModRecordFields {
	createdAt: Date;
	installedBy: string;
	/** Relative to the data root, e.g. "plugins/worldedit-bukkit-7.4.6.jar". */
	path: string;
	projectId: string;
	serverId: Types.ObjectId;
	sha1: string;
	title: string;
	updatedAt: Date;
	versionId: string;
	versionNumber: string;
}

const installedModSchema = new Schema<InstalledModRecordFields>(
	{
		installedBy: { required: true, type: String },
		path: { required: true, type: String },
		projectId: { required: true, type: String },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		sha1: { default: "", type: String },
		title: { required: true, type: String },
		versionId: { required: true, type: String },
		versionNumber: { required: true, type: String },
	},
	{ collection: "installed_mod", timestamps: true }
);

installedModSchema.index({ path: 1, serverId: 1 }, { unique: true });

export type InstalledModRecordDoc = HydratedDocument<InstalledModRecordFields>;

export const InstalledModRecord: Model<InstalledModRecordFields> =
	(mongoose.models.InstalledModRecord as
		| Model<InstalledModRecordFields>
		| undefined) ??
	mongoose.model<InstalledModRecordFields>(
		"InstalledModRecord",
		installedModSchema
	);
