import {
	type JobErrorClass,
	type JobSummaryDto,
	JobSummaryDtoSchema,
	type ProvisionAction,
	type ProvisionJobStatus,
} from "@alchemy/shared/api";

/**
 * Provisioning jobs as the app shows them (v3 H7/H8): the member-safe
 * summary only. `logTail` (settings holders) and the pre-v3 `log` / `error`
 * fields are dropped on parse, so the app never renders raw deploy output.
 */
export type JobRow = Omit<JobSummaryDto, "logTail">;

const JobRowSchema = JobSummaryDtoSchema.omit({ logTail: true });

/** Jobs shown on the server screen. */
export const MAX_JOB_ROWS = 5;

export const JOB_ACTION_LABELS: Record<ProvisionAction, string> = {
	deploy: "Deploy",
	destroy: "Delete",
	hibernate: "Hibernate",
	redeploy: "Redeploy",
	wake: "Wake",
};

export const JOB_STATUS_LABELS: Record<ProvisionJobStatus, string> = {
	canceled: "Canceled",
	failed: "Failed",
	queued: "Queued",
	running: "Running",
	succeeded: "Done",
};

/** Member-safe explanation of a failed job's `errorClass` (same copy as the web panel). */
export const JOB_ERROR_CLASS_LABELS: Record<JobErrorClass, string> = {
	canceled: "The job was canceled.",
	internal: "Something went wrong on our side.",
	provider_capacity:
		"The cloud provider has no capacity for this plan in this region right now.",
	provider_error: "The cloud provider returned an error.",
	provider_rate_limited:
		"The cloud provider is rate limiting requests. Try again in a few minutes.",
	timeout: "The server did not come online in time.",
};

const ACTIVE: ReadonlySet<ProvisionJobStatus> = new Set(["queued", "running"]);

function createdAtMs(job: Pick<JobRow, "createdAt">): number {
	const ms = new Date(job.createdAt).getTime();
	return Number.isFinite(ms) ? ms : 0;
}

/**
 * Parse a `GET /api/servers/:id/jobs` body: v3 `JobSummaryDto[]` or the
 * pre-v3 `ProvisionJobDto[]` (whose `log` is discarded). Malformed items
 * are skipped. Newest first, at most `limit` rows.
 */
export function parseJobRows(body: unknown, limit = MAX_JOB_ROWS): JobRow[] {
	const jobs =
		typeof body === "object" && body !== null && "jobs" in body
			? (body as { jobs: unknown }).jobs
			: null;
	if (!Array.isArray(jobs)) {
		return [];
	}
	const rows: JobRow[] = [];
	for (const item of jobs) {
		const parsed = JobRowSchema.safeParse(item);
		if (parsed.success) {
			rows.push(parsed.data);
		}
	}
	return rows
		.sort((a, b) => createdAtMs(b) - createdAtMs(a))
		.slice(0, Math.max(0, limit));
}

export function isActiveJob(job: Pick<JobRow, "status">): boolean {
	return ACTIVE.has(job.status);
}

/** One-line explanation under a job, or null when the status says it all. */
export function jobDetail(
	job: Pick<JobRow, "attempts" | "errorClass" | "status">
): string | null {
	if (job.status === "failed") {
		return job.errorClass
			? JOB_ERROR_CLASS_LABELS[job.errorClass]
			: "The job failed. The owner and admins can see the full log in the web panel.";
	}
	if (isActiveJob(job) && job.attempts > 1) {
		return `Attempt ${job.attempts}`;
	}
	return null;
}

/** The time a row shows: finished, else started, else queued. */
export function jobTimestamp(
	job: Pick<JobRow, "createdAt" | "finishedAt" | "startedAt">
): string {
	return job.finishedAt ?? job.startedAt ?? job.createdAt;
}

/**
 * Tracks the last status of every job seen on the socket so `job` frames
 * (one per log line for settings holders) only trigger a refetch when a
 * job appears or changes status.
 */
export class JobStatusTracker {
	private readonly statuses = new Map<string, string>();

	/** True when `status` is new for `jobId`. */
	changed(jobId: string, status: string): boolean {
		if (this.statuses.get(jobId) === status) {
			return false;
		}
		this.statuses.set(jobId, status);
		return true;
	}

	reset(): void {
		this.statuses.clear();
	}
}
