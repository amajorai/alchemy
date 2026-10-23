import type {
	ScheduleRunReason,
	ScheduleRunStatus,
	ScheduleStep,
} from "@alchemy/shared/schedules";
import mongoose, {
	type HydratedDocument,
	type Model,
	type Types,
} from "mongoose";

const { Schema } = mongoose;

export interface ScheduleLastRun {
	finishedAt: Date | null;
	log: string;
	/** Why the control plane skipped the run (v3 H6); null for normal runs. */
	reason?: ScheduleRunReason | null;
	startedAt: Date;
	status: ScheduleRunStatus;
	trigger: "schedule" | "manual";
}

/** A scheduled task of a game server (F2). */
export interface ScheduleFields {
	createdAt: Date;
	/** 5-field cron expression evaluated in `timezone`. */
	cron: string;
	enabled: boolean;
	lastRun: ScheduleLastRun | null;
	/** Scheduler instance holding the run lock. */
	lockedBy: string | null;
	/** Lease end; a lock past it belongs to a dead instance. */
	lockedUntil: Date | null;
	name: string;
	/** Next fire time; null while disabled. Advanced when a run is claimed. */
	nextRunAt: Date | null;
	onlyWhenEmpty: boolean;
	serverId: Types.ObjectId;
	/** Validated with `ScheduleStepSchema` before every write. */
	steps: ScheduleStep[];
	timezone: string;
	updatedAt: Date;
	/** Creator. */
	userId: string;
}

const lastRunSchema = new Schema<ScheduleLastRun>(
	{
		finishedAt: { default: null, type: Date },
		log: { default: "", type: String },
		reason: {
			default: null,
			enum: ["creator_lost_permission", null],
			type: String,
		},
		startedAt: { required: true, type: Date },
		status: {
			enum: ["running", "succeeded", "failed", "skipped"],
			required: true,
			type: String,
		},
		trigger: { enum: ["schedule", "manual"], required: true, type: String },
	},
	{ _id: false }
);

const scheduleSchema = new Schema<ScheduleFields>(
	{
		cron: { required: true, type: String },
		enabled: { default: true, type: Boolean },
		lastRun: { default: null, type: lastRunSchema },
		lockedBy: { default: null, type: String },
		lockedUntil: { default: null, type: Date },
		name: { maxlength: 64, required: true, trim: true, type: String },
		nextRunAt: { default: null, type: Date },
		onlyWhenEmpty: { default: false, type: Boolean },
		serverId: {
			ref: "GameServer",
			required: true,
			type: Schema.Types.ObjectId,
		},
		steps: { default: () => [], type: Schema.Types.Mixed },
		timezone: { default: "UTC", type: String },
		userId: { required: true, type: String },
	},
	{ collection: "schedule", minimize: false, timestamps: true }
);

scheduleSchema.index({ enabled: 1, nextRunAt: 1 });
scheduleSchema.index({ serverId: 1 });

export type ScheduleDoc = HydratedDocument<ScheduleFields>;

export const Schedule: Model<ScheduleFields> =
	(mongoose.models.Schedule as Model<ScheduleFields> | undefined) ??
	mongoose.model<ScheduleFields>("Schedule", scheduleSchema);
