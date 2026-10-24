import type { FleetRedeployInput } from "@alchemy/shared/fleet";
import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export type RolloutBatchStatus =
	| "pending"
	| "running"
	| "succeeded"
	| "failed"
	| "canceled";

export interface RolloutBatchFields {
	failed: number;
	index: number;
	/** When the batch's jobs may start; null until scheduled. */
	runAfter: Date | null;
	serverIds: string[];
	startedAt: Date | null;
	status: RolloutBatchStatus;
	succeeded: number;
}

/** A staged fleet redeploy (v4 F4). */
export interface FleetRolloutFields {
	batches: RolloutBatchFields[];
	createdAt: Date;
	createdBy: string;
	haltedReason: "failure_threshold" | "manual" | null;
	input: FleetRedeployInput;
	/** Lease of the instance advancing the rollout. */
	lockedUntil: Date | null;
	status: "running" | "halted" | "completed" | "canceled";
	targetBuildId: string;
	updatedAt: Date;
}

const batchSchema = new Schema<RolloutBatchFields>(
	{
		failed: { default: 0, type: Number },
		index: { required: true, type: Number },
		runAfter: { default: null, type: Date },
		serverIds: { default: () => [], type: [String] },
		startedAt: { default: null, type: Date },
		status: { default: "pending", type: String },
		succeeded: { default: 0, type: Number },
	},
	{ _id: false }
);

const fleetRolloutSchema = new Schema<FleetRolloutFields>(
	{
		batches: { default: () => [], type: [batchSchema] },
		createdBy: { required: true, type: String },
		haltedReason: { default: null, type: String },
		input: { required: true, type: Schema.Types.Mixed },
		lockedUntil: { default: null, type: Date },
		status: { default: "running", type: String },
		targetBuildId: { required: true, type: String },
	},
	{ collection: "fleet_rollout", timestamps: true }
);

fleetRolloutSchema.index({ status: 1, createdAt: -1 });

export type FleetRolloutDoc = HydratedDocument<FleetRolloutFields>;
export type FleetRolloutLean = FleetRolloutFields & { _id: Types.ObjectId };

export const FleetRollout: Model<FleetRolloutFields> =
	(mongoose.models.FleetRollout as Model<FleetRolloutFields> | undefined) ??
	mongoose.model<FleetRolloutFields>("FleetRollout", fleetRolloutSchema);
