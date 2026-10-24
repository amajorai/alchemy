import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * Global provisioner concurrency (v4 F4): one lease document per slot
 * (`_id` = slot index), held by the job that runs in it and refreshed by
 * the worker's heartbeat. A lease past `lockedUntil` is free again.
 */
export interface ProvisionerSlotFields {
	_id: number;
	jobId: string | null;
	lockedBy: string | null;
	lockedUntil: Date | null;
}

const provisionerSlotSchema = new Schema<ProvisionerSlotFields>(
	{
		_id: { required: true, type: Number },
		jobId: { default: null, type: String },
		lockedBy: { default: null, type: String },
		lockedUntil: { default: null, type: Date },
	},
	{ collection: "provisioner_slots", versionKey: false }
);

export const ProvisionerSlot: Model<ProvisionerSlotFields> =
	(mongoose.models.ProvisionerSlot as
		| Model<ProvisionerSlotFields>
		| undefined) ??
	mongoose.model<ProvisionerSlotFields>(
		"ProvisionerSlot",
		provisionerSlotSchema
	);

/** Platform-wide provisioner state (`_id: "hetzner"`): the 429 backoff. */
export interface ProvisionerStateFields {
	_id: string;
	/** Consecutive 429s (exponential backoff). */
	backoffAttempts: number;
	/** No job is claimed before this. */
	backoffUntil: Date | null;
}

const provisionerStateSchema = new Schema<ProvisionerStateFields>(
	{
		_id: { required: true, type: String },
		backoffAttempts: { default: 0, type: Number },
		backoffUntil: { default: null, type: Date },
	},
	{ collection: "provisioner_state", versionKey: false }
);

export const ProvisionerState: Model<ProvisionerStateFields> =
	(mongoose.models.ProvisionerState as
		| Model<ProvisionerStateFields>
		| undefined) ??
	mongoose.model<ProvisionerStateFields>(
		"ProvisionerState",
		provisionerStateSchema
	);
