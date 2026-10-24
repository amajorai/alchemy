import { METRICS_COLLECTION } from "@alchemy/shared/metrics";
import mongoose, { type Model, type Types } from "mongoose";

const { Schema } = mongoose;

/** Longest plan retention: the collection-wide expiry of the time series. */
export const METRICS_MAX_RETENTION_DAYS = 30;

/**
 * One per-minute sample of a server (v4 F11), in a time-series collection
 * (`timeField: at`, `metaField: serverId`). MongoDB only allows a TTL on
 * time-series collections collection-wide, so samples expire after the
 * longest retention and the nightly sweep trims shorter plan retentions.
 */
export interface ServerMetricFields {
	at: Date;
	cpuAvg: number;
	cpuMax: number;
	diskTotalBytes: number;
	diskUsedBytes: number;
	memoryAvgBytes: number;
	memoryLimitBytes: number;
	memoryMaxBytes: number;
	netRxBytes: number;
	netTxBytes: number;
	playersMax: number | null;
	serverId: Types.ObjectId;
}

const serverMetricSchema = new Schema<ServerMetricFields>(
	{
		at: { required: true, type: Date },
		cpuAvg: { default: 0, type: Number },
		cpuMax: { default: 0, type: Number },
		diskTotalBytes: { default: 0, type: Number },
		diskUsedBytes: { default: 0, type: Number },
		memoryAvgBytes: { default: 0, type: Number },
		memoryLimitBytes: { default: 0, type: Number },
		memoryMaxBytes: { default: 0, type: Number },
		netRxBytes: { default: 0, type: Number },
		netTxBytes: { default: 0, type: Number },
		playersMax: { default: null, type: Number },
		serverId: { required: true, type: Schema.Types.ObjectId },
	},
	{
		collection: METRICS_COLLECTION,
		expireAfterSeconds: METRICS_MAX_RETENTION_DAYS * 24 * 60 * 60,
		timeseries: {
			granularity: "minutes",
			metaField: "serverId",
			timeField: "at",
		},
		versionKey: false,
	}
);

export const ServerMetric: Model<ServerMetricFields> =
	(mongoose.models.ServerMetric as Model<ServerMetricFields> | undefined) ??
	mongoose.model<ServerMetricFields>("ServerMetric", serverMetricSchema);
