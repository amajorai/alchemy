import {
	JOB_LOG_TAIL_BYTES,
	type JobDetailDto,
	type JobErrorClass,
	type JobSummaryDto,
	type ProvisionAction,
	type ProvisionJobStatus,
} from "@alchemy/shared/api";

/**
 * A job as returned by `GET /jobs`. v3 APIs return a {@link JobSummaryDto}
 * (no log; `logTail` only for `settings` holders). Pre-v3 APIs return the
 * full `ProvisionJobDto` with `log` and `error` for every member, so both
 * optional fields are kept and preferred when present.
 */
export type JobListItem = JobSummaryDto & {
	error?: string | null;
	log?: string;
};

export interface JobListResponse {
	jobs: JobListItem[];
}

export interface JobFrame {
	jobId: string;
	logAppend: string;
	status: string;
}

export const ACTION_LABELS: Record<ProvisionAction, string> = {
	deploy: "Deploy",
	destroy: "Delete",
	hibernate: "Hibernate",
	redeploy: "Redeploy",
	wake: "Wake",
};

/** Row label of a job; v4 network-only redeploys read "Network update". */
export function jobActionLabel(
	job: Pick<JobSummaryDto, "action"> & { scope?: JobSummaryDto["scope"] }
): string {
	if (job.action === "redeploy" && job.scope === "network") {
		return "Network update";
	}
	return ACTION_LABELS[job.action];
}

/** Member-safe explanation of a failed job's `errorClass` (v3 H7). */
export const ERROR_CLASS_LABELS: Record<JobErrorClass, string> = {
	canceled: "The job was canceled.",
	internal: "Something went wrong on our side.",
	provider_capacity:
		"The cloud provider has no capacity for this plan in this region right now.",
	provider_error: "The cloud provider returned an error.",
	provider_rate_limited:
		"The cloud provider is rate limiting requests. Try again in a few minutes.",
	timeout: "The server did not come online in time.",
};

const TERMINAL: ReadonlySet<ProvisionJobStatus> = new Set([
	"succeeded",
	"failed",
	"canceled",
]);

const STATUSES: ReadonlySet<string> = new Set<ProvisionJobStatus>([
	"queued",
	"running",
	"succeeded",
	"failed",
	"canceled",
]);

export function isTerminalJobStatus(status: string): boolean {
	return TERMINAL.has(status as ProvisionJobStatus);
}

function asStatus(
	status: string,
	fallback: ProvisionJobStatus
): ProvisionJobStatus {
	return STATUSES.has(status) ? (status as ProvisionJobStatus) : fallback;
}

/** Newest first. */
export function sortJobs<T extends Pick<JobSummaryDto, "createdAt">>(
	jobs: readonly T[]
): T[] {
	return [...jobs].sort(
		(a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
	);
}

/** Keep the last `max` characters, cut at a line start when possible. */
export function trimLogTail(log: string, max = JOB_LOG_TAIL_BYTES): string {
	if (log.length <= max) {
		return log;
	}
	const tail = log.slice(log.length - max);
	const newline = tail.indexOf("\n");
	return newline >= 0 && newline < tail.length - 1
		? tail.slice(newline + 1)
		: tail;
}

/**
 * Apply a live `job` WS frame to one list item: the status always, the log
 * text to `log` (pre-v3 list) or `logTail` (v3, settings holders only).
 * Sockets without `settings` receive `logAppend: ""`.
 */
export function applyJobFrameToItem(
	job: JobListItem,
	frame: JobFrame
): JobListItem {
	const next: JobListItem = {
		...job,
		status: asStatus(frame.status, job.status),
	};
	if (frame.logAppend) {
		if (job.log !== undefined) {
			next.log = job.log + frame.logAppend;
		}
		if (job.logTail !== undefined) {
			next.logTail = trimLogTail(job.logTail + frame.logAppend);
		}
	}
	return next;
}

/** Merge a frame into the cached list; `found: false` means a refetch is needed. */
export function mergeJobFrame(
	prev: JobListResponse,
	frame: JobFrame
): { found: boolean; next: JobListResponse } {
	let found = false;
	const jobs = prev.jobs.map((job) => {
		if (job.id !== frame.jobId) {
			return job;
		}
		found = true;
		return applyJobFrameToItem(job, frame);
	});
	return { found, next: { jobs } };
}

/** Append a frame to a cached job detail (the expanded job's live tail). */
export function applyJobFrameToDetail(
	detail: JobDetailDto,
	frame: JobFrame
): JobDetailDto {
	return {
		...detail,
		log: detail.log + frame.logAppend,
		status: asStatus(frame.status, detail.status),
	};
}

/**
 * The timeline starts collapsed when the latest job succeeded (v3 H8): a
 * healthy server only needs the one-line summary.
 */
export function timelineCollapsedByDefault(
	jobs: readonly Pick<JobSummaryDto, "createdAt" | "status">[]
): boolean {
	const [latest] = sortJobs(jobs);
	return latest?.status === "succeeded";
}

/** Whether a row should start expanded: running, or the latest job failed. */
export function jobStartsOpen(
	job: Pick<JobSummaryDto, "id" | "status">,
	latestId: string | undefined
): boolean {
	return (
		job.status === "running" || (job.status === "failed" && job.id === latestId)
	);
}

/**
 * Text shown for a job before (or instead of) its full log: the pre-v3
 * `log`, else the v3 `logTail`, else null (no log access).
 */
export function inlineJobLog(job: JobListItem): string | null {
	if (job.log !== undefined) {
		return job.log;
	}
	return job.logTail ?? null;
}

/** Whether the full log must be fetched from `GET /jobs/:jobId`. */
export function needsJobDetail(job: JobListItem): boolean {
	return job.log === undefined;
}
