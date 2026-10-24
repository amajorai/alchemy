import type { LocationId } from "@alchemy/shared/plans";
import mongoose, { type HydratedDocument, type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * A waker VM (F1), upserted from the headers of every waker API call. The
 * provisioner passes `hetznerServerId` of a fresh node of the server's
 * location to hibernating stacks as `GS_WAKER_SERVER_ID`.
 */
export interface WakerNodeFields {
	createdAt: Date;
	/** Numeric Hetzner server id (string). */
	hetznerServerId: string;
	lastSeenAt: Date;
	location: LocationId;
	remoteIp: string;
	updatedAt: Date;
	version: string;
}

const wakerNodeSchema = new Schema<WakerNodeFields>(
	{
		hetznerServerId: { required: true, type: String },
		lastSeenAt: { required: true, type: Date },
		location: { required: true, type: String },
		remoteIp: { default: "", type: String },
		version: { default: "", type: String },
	},
	{ collection: "waker_node", timestamps: true }
);

wakerNodeSchema.index({ location: 1 }, { unique: true });

export type WakerNodeDoc = HydratedDocument<WakerNodeFields>;

export const WakerNode: Model<WakerNodeFields> =
	(mongoose.models.WakerNode as Model<WakerNodeFields> | undefined) ??
	mongoose.model<WakerNodeFields>("WakerNode", wakerNodeSchema);
