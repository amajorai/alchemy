import {
	CRASH_INCIDENT_TTL_DAYS,
	type CrashIncidentState,
	type CrashReport,
} from "@alchemy/shared/crashes";
import mongoose, { type Model, type Types } from "mongoose";

const { Schema } = mongoose;

/**
 * v7 P1: one crash of a server's game (or a crash loop folded into one
 * incident). Built by the control plane from the console scrollback and
 * the agent's crash report; signature ids reference
 * `CRASH_SIGNATURES` of `@alchemy/shared/crashes`. Expires after
 * {@link CRASH_INCIDENT_TTL_DAYS} after its latest crash (TTL on
 * `lastAt`, so a long-running incident is not deleted while it still
 * crashes); the control plane also
 * keeps at most `MAX_CRASH_INCIDENTS_PER_SERVER` per server.
 */
export interface CrashIncidentFields {
	_id: Types.ObjectId;
	/** First crash of the incident. */
	at: Date;
	/** Console lines before the crash (newest last, secrets redacted). */
	consoleTail: string[];
	/** Crash report attached by the agent (`crash-report`), redacted. */
	crashReport: CrashReport | null;
	/** Crash report path the console announced (older agents). */
	crashReportPath: string | null;
	/** Latest crash folded into this incident. */
	lastAt: Date;
	occurrences: number;
	/**
	 * Latest crashes of the incident inside the crash-loop window (at most
	 * `CRASH_LOOP_OCCURRENCES`); older documents lack it.
	 */
	recentAts?: Date[];
	serverId: Types.ObjectId;
	signatureIds: string[];
	state: CrashIncidentState;
}

export type CrashIncidentDoc = mongoose.HydratedDocument<CrashIncidentFields>;

const crashReportSchema = new Schema<CrashReport>(
	{
		excerpt: { required: true, type: String },
		path: { required: true, type: String },
		truncated: { default: false, type: Boolean },
	},
	{ _id: false }
);

const crashIncidentSchema = new Schema<CrashIncidentFields>(
	{
		at: { required: true, type: Date },
		consoleTail: { default: [], type: [String] },
		crashReport: { default: null, type: crashReportSchema },
		crashReportPath: { default: null, type: String },
		lastAt: { required: true, type: Date },
		occurrences: { default: 1, min: 1, type: Number },
		recentAts: { default: [], type: [Date] },
		serverId: { required: true, type: Schema.Types.ObjectId },
		signatureIds: { default: [], type: [String] },
		state: {
			default: "crashed",
			enum: ["crashed", "crash_loop"],
			type: String,
		},
	},
	{ collection: "crash_incidents", versionKey: false }
);

crashIncidentSchema.index({ serverId: 1, at: -1 }, { name: "serverId_at" });
crashIncidentSchema.index(
	{ lastAt: 1 },
	{
		expireAfterSeconds: CRASH_INCIDENT_TTL_DAYS * 24 * 60 * 60,
		name: "lastAt_ttl",
	}
);

/** The TTL on the first crash (`at`), replaced by `lastAt_ttl`; dropped by `syncIndexes`. */
export const OBSOLETE_CRASH_INCIDENT_INDEXES = ["at_ttl"];

export const CrashIncident: Model<CrashIncidentFields> =
	(mongoose.models.CrashIncident as Model<CrashIncidentFields> | undefined) ??
	mongoose.model<CrashIncidentFields>("CrashIncident", crashIncidentSchema);
