import { jobLogTail } from "@alchemy/db/dto";
import {
	FAILED_JOB_RETENTION_MS,
	ProvisionJob,
} from "@alchemy/db/models/provision-job.model";

import { createLogger } from "../lib/logger";
import { REDACTED, Redactor } from "../provisioner/job-log";

const log = createLogger("migrations.job-logs");

/**
 * `NAME=value` / `NAME: value` assignments of secret-looking environment
 * variables (GS_AGENT_TOKEN, HCLOUD_TOKEN, DATABASE_URL, ...). Pre-v3 logs
 * may hold per-server values (the agent token) that are no longer known in
 * plaintext, so they are redacted by shape as well as by value.
 */
const SECRET_ASSIGNMENT =
	/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|DATABASE_URL|STATE_URL)[A-Z0-9_]*)(\s*[=:]\s*["']?)(?!\[redacted\])[^\s"']+/g;

const FINAL_STATUSES = ["succeeded", "failed", "canceled"] as const;
const BATCH_SIZE = 100;

export interface JobLogMigrationResult {
	/** Jobs whose log / error were redacted and got a `logTail`. */
	redacted: number;
	/** Failed jobs that got a `failedExpiresAt` (90-day retention). */
	retention: number;
}

/** Redact a pre-v3 log or error: known platform secrets, then by shape. */
export function redactLegacyJobText(redactor: Redactor, text: string): string {
	return redactor
		.redact(text)
		.replace(
			SECRET_ASSIGNMENT,
			(_match, name: string, separator: string) =>
				`${name}${separator}${REDACTED}`
		);
}

/**
 * v3 H7/H8 boot migration (idempotent): finished jobs from before v3 have a
 * stored, unredacted `log` and no `logTail`. Redact their log and error with
 * the platform secrets, store the tail (so the DTO fallback on the raw log
 * is never reached again), and give failed ones the 90-day retention.
 */
export async function migrateJobLogs(deps: {
	secrets: readonly (string | null | undefined)[];
}): Promise<JobLogMigrationResult> {
	const redactor = new Redactor(deps.secrets);
	const result: JobLogMigrationResult = { redacted: 0, retention: 0 };
	const cursor = ProvisionJob.find({
		$or: [{ logTail: { $exists: false } }, { logTail: "" }],
		log: { $nin: ["", null] },
		status: { $in: FINAL_STATUSES },
	})
		.select({ error: 1, log: 1 })
		.lean()
		.batchSize(BATCH_SIZE)
		.cursor();
	for await (const job of cursor) {
		const redactedLog = redactLegacyJobText(redactor, job.log ?? "");
		await ProvisionJob.updateOne(
			{ _id: job._id },
			{
				$set: {
					error:
						typeof job.error === "string"
							? redactLegacyJobText(redactor, job.error)
							: null,
					log: redactedLog,
					// Non-empty (the log is), so the job is not picked up again.
					logTail: jobLogTail(redactedLog),
				},
			}
		).exec();
		result.redacted += 1;
	}
	const retention = await ProvisionJob.updateMany(
		{ failedExpiresAt: null, status: "failed" },
		[
			{
				$set: {
					failedExpiresAt: {
						$add: [
							{ $ifNull: ["$finishedAt", "$createdAt"] },
							FAILED_JOB_RETENTION_MS,
						],
					},
				},
			},
		],
		{ updatePipeline: true }
	).exec();
	result.retention = retention.modifiedCount;
	if (result.redacted > 0 || result.retention > 0) {
		log.info("migrated pre-v3 job logs", { ...result });
	}
	return result;
}
