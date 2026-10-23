import type { ProvisionAction } from "@alchemy/shared/api";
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
	finishedAt: Date | null;
	lockedAt: Date | null;
	lockedBy: string | null;
	log: string;
	maxAttempts: number;
	runAfter: Date;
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
		finishedAt: { default: null, type: Date },
		lockedAt: { default: null, type: Date },
		lockedBy: { default: null, type: String },
		log: { default: "", type: String },
		maxAttempts: { default: 3, type: Number },
		runAfter: { default: Date.now, type: Date },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		startedAt: { default: null, type: Date },
		status: { default: "queued", enum: JOB_STATUSES, type: String },
	},
	{ collection: "provision_job", timestamps: true }
);

/** Queue polling: oldest runnable job first. */
provisionJobSchema.index({ createdAt: 1, runAfter: 1, status: 1 });
provisionJobSchema.index({ createdAt: -1, serverId: 1 });

/** Keep only the last `JOB_LOG_MAX_BYTES` (approximately, by UTF-16 length) of a log. */
export function capJobLog(log: string): string {
	if (log.length <= JOB_LOG_MAX_BYTES) {
		return log;
	}
	const tail = log.slice(log.length - JOB_LOG_MAX_BYTES);
	const newline = tail.indexOf("\n");
	return `[… earlier output truncated …]\n${newline >= 0 ? tail.slice(newline + 1) : tail}`;
}

export type ProvisionJobDoc = HydratedDocument<ProvisionJobFields>;

export const ProvisionJob: Model<ProvisionJobFields> =
	(mongoose.models.ProvisionJob as Model<ProvisionJobFields> | undefined) ??
	mongoose.model<ProvisionJobFields>("ProvisionJob", provisionJobSchema);
