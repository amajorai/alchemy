import type { JobErrorClass, ProvisionAction } from "@alchemy/shared/api";
import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export const JOB_STATUSES = [
	"queued",
	"running",
	"succeeded",
	"failed",
	"canceled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const PROVISION_ACTIONS: readonly ProvisionAction[] = [
	"deploy",
	"hibernate",
	"wake",
	"destroy",
	"redeploy",
];

/** Max size of the stored job log; older output is dropped from the head. */
export const JOB_LOG_MAX_BYTES = 256 * 1024;

/** Succeeded / canceled jobs are deleted this long after they finished (v3 H8). */
export const JOB_RETENTION_SECONDS = 30 * 24 * 60 * 60;
/** Failed jobs are kept longer for support (`failedExpiresAt`, v3 H8). */
export const FAILED_JOB_RETENTION_MS = 90 * 24 * 60 * 60_000;

export interface ProvisionJobContext {
	from?: string;
	reason: string;
	to?: string;
	[key: string]: unknown;
}

export interface ProvisionJobFields {
	action: ProvisionAction;
	attempts: number;
	/**
	 * Why the job exists, when it is part of a larger operation, e.g.
	 * `{ reason: "plan_change", from, to }` (F6). Null for plain jobs.
	 */
	context: ProvisionJobContext | null;
	createdAt: Date;
	error: string | null;
	/** Coarse failure cause, safe to show to every member (v3 H7). */
	errorClass: JobErrorClass | null;
	/** TTL anchor of failed jobs (finishedAt + 90 d); null otherwise (v3 H8). */
	failedExpiresAt: Date | null;
	finishedAt: Date | null;
	lockedAt: Date | null;
	lockedBy: string | null;
	/** Redacted log (v3 H7), capped at JOB_LOG_MAX_BYTES. */
	log: string;
	/** Last JOB_LOG_TAIL_BYTES of `log`, returned with job summaries (v3 H8). */
	logTail: string;
	maxAttempts: number;
	/** v4 F4: lower runs first (`JOB_PRIORITY`: interactive 0, background 1, fleet 2). */
	priority: number;
	/** v4 F4: the fleet rollout that queued the job; null otherwise. */
	rolloutId: Types.ObjectId | null;
	runAfter: Date;
	/** v4: "network" = a redeploy that only reconciles DNS / firewall / ports. */
	scope: "network" | null;
	serverId: Types.ObjectId;
	startedAt: Date | null;
	status: JobStatus;
	updatedAt: Date;
}

const provisionJobSchema = new Schema<ProvisionJobFields>(
	{
		action: { enum: PROVISION_ACTIONS, required: true, type: String },
		attempts: { default: 0, type: Number },
		context: { default: null, type: Schema.Types.Mixed },
		error: { default: null, type: String },
		errorClass: { default: null, type: String },
		failedExpiresAt: { default: null, type: Date },
		finishedAt: { default: null, type: Date },
		lockedAt: { default: null, type: Date },
		lockedBy: { default: null, type: String },
		log: { default: "", type: String },
		logTail: { default: "", type: String },
		maxAttempts: { default: 3, type: Number },
		priority: { default: 0, type: Number },
		rolloutId: { default: null, type: Schema.Types.ObjectId },
		runAfter: { default: Date.now, type: Date },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		scope: { default: null, type: String },
		startedAt: { default: null, type: Date },
		status: { default: "queued", enum: JOB_STATUSES, type: String },
	},
	{ collection: "provision_job", timestamps: true }
);

// Key order matters (equality, then sort/range): biome's useSortedKeys is off
// for this directory (v3 H8).
/** Queue polling (`claimNext`): queued jobs, oldest first. */
provisionJobSchema.index({ status: 1, createdAt: 1 });
/** v4 F4: claim order `{priority, runAfter, createdAt}` among queued jobs. */
provisionJobSchema.index({ status: 1, priority: 1, runAfter: 1, createdAt: 1 });
/** v4 F4: jobs of a fleet rollout. */
provisionJobSchema.index({ rolloutId: 1 }, { sparse: true });
/** Per-server job lists (`/jobs`, pending checks). */
provisionJobSchema.index({ serverId: 1, createdAt: -1 });
/** Stale-lock sweeps (`recoverStale`). */
provisionJobSchema.index({ status: 1, lockedAt: 1 });
/** Retention: finished successful / canceled jobs expire after 30 days. */
provisionJobSchema.index(
	{ finishedAt: 1 },
	{
		expireAfterSeconds: JOB_RETENTION_SECONDS,
		name: "finishedAt_ttl",
		partialFilterExpression: {
			status: { $in: ["succeeded", "canceled"] },
		},
	}
);
/** Retention: failed jobs expire at `failedExpiresAt` (90 days). */
provisionJobSchema.index(
	{ failedExpiresAt: 1 },
	{ expireAfterSeconds: 0, name: "failedExpiresAt_ttl" }
);

/** Pre-v3 indexes whose key order was alphabetised; dropped by `syncIndexes`. */
export const OBSOLETE_PROVISION_JOB_INDEXES = [
	"createdAt_1_runAfter_1_status_1",
	"createdAt_-1_serverId_1",
];

export type ProvisionJobDoc = HydratedDocument<ProvisionJobFields>;

export const ProvisionJob: Model<ProvisionJobFields> =
	(mongoose.models.ProvisionJob as Model<ProvisionJobFields> | undefined) ??
	mongoose.model<ProvisionJobFields>("ProvisionJob", provisionJobSchema);
