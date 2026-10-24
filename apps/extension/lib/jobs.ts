import type {
	JobErrorClass,
	JobSummaryDto,
	ProvisionAction,
	ProvisionJobStatus,
} from "@alchemy/shared/api";

/**
 * Provisioning job as the popup shows it (v3 H7/H8): the member-safe
 * summary without `logTail`. Validated by hand so the popup does not bundle
 * zod; pre-v3 `ProvisionJobDto` items parse too, and their raw `log` and
 * `error` are dropped.
 */
export type JobRow = Pick<
	JobSummaryDto,
	"action" | "attempts" | "createdAt" | "errorClass" | "id" | "status"
>;

const ACTIONS: Record<ProvisionAction, string> = {
	deploy: "Deploy",
	destroy: "Delete",
	hibernate: "Hibernate",
	redeploy: "Redeploy",
	wake: "Wake",
};

const STATUSES: Record<ProvisionJobStatus, string> = {
	canceled: "canceled",
	failed: "failed",
	queued: "queued",
	running: "running",
	succeeded: "done",
};

/** Member-safe explanation of a failed job's `errorClass` (same copy as the web panel). */
const ERROR_CLASSES: Record<JobErrorClass, string> = {
	canceled: "The job was canceled.",
	internal: "Something went wrong on our side.",
	provider_capacity:
		"The cloud provider has no capacity for this plan in this region right now.",
	provider_error: "The cloud provider returned an error.",
	provider_rate_limited:
		"The cloud provider is rate limiting requests. Try again in a few minutes.",
	timeout: "The server did not come online in time.",
};

function isKey<T extends string>(
	record: Record<T, string>,
	value: unknown
): value is T {
	return typeof value === "string" && Object.hasOwn(record, value);
}

/** One job item, or null when it is malformed. */
export function toJobRow(value: unknown): JobRow | null {
	if (typeof value !== "object" || value === null) {
		return null;
	}
	const item = value as Record<string, unknown>;
	if (
		typeof item.id !== "string" ||
		typeof item.createdAt !== "string" ||
		!isKey(ACTIONS, item.action) ||
		!isKey(STATUSES, item.status)
	) {
		return null;
	}
	const row: JobRow = {
		action: item.action,
		attempts: typeof item.attempts === "number" ? item.attempts : 1,
		createdAt: item.createdAt,
		id: item.id,
		status: item.status,
	};
	if (isKey(ERROR_CLASSES, item.errorClass)) {
		row.errorClass = item.errorClass;
	}
	return row;
}

function createdAtMs(row: JobRow): number {
	const ms = new Date(row.createdAt).getTime();
	return Number.isFinite(ms) ? ms : 0;
}

/** The newest job of a `GET /api/servers/:id/jobs` body, or null. */
export function latestJob(body: unknown): JobRow | null {
	const jobs =
		typeof body === "object" && body !== null && "jobs" in body
			? (body as { jobs: unknown }).jobs
			: null;
	if (!Array.isArray(jobs)) {
		return null;
	}
	let latest: JobRow | null = null;
	for (const item of jobs) {
		const row = toJobRow(item);
		if (row && (!latest || createdAtMs(row) > createdAtMs(latest))) {
			latest = row;
		}
	}
	return latest;
}

/** Short status line, e.g. "Deploy running (attempt 2)" or "Wake failed: …". */
export function jobLine(job: JobRow): string {
	const head = `${ACTIONS[job.action]} ${STATUSES[job.status]}`;
	if (job.status === "failed") {
		return job.errorClass ? `${head}: ${ERROR_CLASSES[job.errorClass]}` : head;
	}
	if (
		(job.status === "running" || job.status === "queued") &&
		job.attempts > 1
	) {
		return `${head} (attempt ${job.attempts})`;
	}
	return head;
}
