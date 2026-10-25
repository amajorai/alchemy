import type { ComponentStatus } from "@alchemy/shared/observability";
import { STATUS_HISTORY_DAYS } from "@alchemy/shared/observability";
import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * v6 L12: one sample of the public platform status per watchdog tick
 * (about one a minute, written by the instance holding the watchdog
 * lease). `/api/status` folds them into daily uptime. The collection is
 * bounded by a TTL of {@link STATUS_HISTORY_DAYS} days (about 130k
 * documents at most); MongoDB does not allow TTL indexes on capped
 * collections, so the TTL is the cap.
 */
export interface PlatformStatusSampleFields {
	at: Date;
	/** Status per component id (`api`, `provisioning`, `wake`). */
	components: Record<string, ComponentStatus>;
	status: ComponentStatus;
}

export const STATUS_SAMPLE_TTL_SECONDS = STATUS_HISTORY_DAYS * 24 * 60 * 60;

const platformStatusSampleSchema = new Schema<PlatformStatusSampleFields>(
	{
		at: { required: true, type: Date },
		components: { default: () => ({}), type: Schema.Types.Mixed },
		status: { required: true, type: String },
	},
	{ collection: "platform_status_samples", minimize: false, versionKey: false }
);
platformStatusSampleSchema.index(
	{ at: 1 },
	{ expireAfterSeconds: STATUS_SAMPLE_TTL_SECONDS }
);

export const PlatformStatusSample: Model<PlatformStatusSampleFields> =
	(mongoose.models.PlatformStatusSample as
		| Model<PlatformStatusSampleFields>
		| undefined) ??
	mongoose.model<PlatformStatusSampleFields>(
		"PlatformStatusSample",
		platformStatusSampleSchema
	);
