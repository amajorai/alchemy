import { toObjectId } from "@alchemy/db/ids";
import {
	ProvisionJob,
	type ProvisionJobContext,
	type ProvisionJobDoc,
} from "@alchemy/db/models/provision-job.model";
import type { ProvisionAction } from "@alchemy/shared/api";

export const DEFAULT_MAX_ATTEMPTS = 3;

export interface EnqueueOptions {
	/** Why the job exists (e.g. `{ reason: "plan_change", from, to }`). */
	context?: ProvisionJobContext;
	maxAttempts?: number;
	runAfter?: Date;
}

/** Mongo-backed provision job queue. Jobs for one server are strictly serialized. */
export class JobQueue {
	/**
	 * Queue a job. Idempotent: when a queued job with the same action already
	 * exists for the server it is returned instead of creating a duplicate.
	 */
	async enqueue(
		serverId: string,
		action: ProvisionAction,
		options: EnqueueOptions = {}
	): Promise<ProvisionJobDoc> {
		const existing = await ProvisionJob.findOne({
			action,
			serverId: toObjectId(serverId),
			status: "queued",
		}).exec();
		if (existing) {
			if (options.context && !existing.context) {
				existing.context = options.context;
				await existing.save();
			}
			return existing;
		}
		return ProvisionJob.create({
			action,
			context: options.context ?? null,
			maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
			runAfter: options.runAfter ?? new Date(),
			serverId: toObjectId(serverId),
			status: "queued",
		});
	}

	/** Cancel every queued (not running) job of a server. */
	async cancelQueued(serverId: string, reason: string): Promise<number> {
		const result = await ProvisionJob.updateMany(
			{ serverId: toObjectId(serverId), status: "queued" },
			{ $set: { error: reason, finishedAt: new Date(), status: "canceled" } }
		).exec();
		return result.modifiedCount;
	}

	async hasPendingJob(
		serverId: string,
		actions?: ProvisionAction[]
	): Promise<boolean> {
		const filter: Record<string, unknown> = {
			serverId: toObjectId(serverId),
			status: { $in: ["queued", "running"] },
		};
		if (actions) {
			filter.action = { $in: actions };
		}
		return (await ProvisionJob.exists(filter).exec()) !== null;
	}

	/** Whether a not-yet-started (queued) job exists for the server. */
	async hasQueuedJob(serverId: string): Promise<boolean> {
		return (
			(await ProvisionJob.exists({
				serverId: toObjectId(serverId),
				status: "queued",
			}).exec()) !== null
		);
	}

	countJobs(serverId: string): Promise<number> {
		return ProvisionJob.countDocuments({
			serverId: toObjectId(serverId),
		}).exec();
	}

	list(serverId: string, limit = 20): Promise<ProvisionJobDoc[]> {
		return ProvisionJob.find({ serverId: toObjectId(serverId) })
			.sort({ createdAt: -1 })
			.limit(limit)
			.exec();
	}

	/**
	 * Atomically claim the next runnable job: the oldest queued job of a server
	 * that has no running job, whose `runAfter` has passed. Only the oldest
	 * queued job of each server is eligible so actions keep their order.
	 */
	async claimNext(
		workerId: string,
		now = new Date()
	): Promise<ProvisionJobDoc | null> {
		const busy = await ProvisionJob.distinct("serverId", {
			status: "running",
		}).exec();
		const candidates = await ProvisionJob.find({
			serverId: { $nin: busy },
			status: "queued",
		})
			.sort({ createdAt: 1 })
			.limit(200)
			.select({ _id: 1, runAfter: 1, serverId: 1 })
			.lean()
			.exec();
		const seen = new Set<string>();
		for (const candidate of candidates) {
			const key = candidate.serverId.toString();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			if (candidate.runAfter > now) {
				continue;
			}
			const claimed = await ProvisionJob.findOneAndUpdate(
				{ _id: candidate._id, status: "queued" },
				{
					$inc: { attempts: 1 },
					$set: {
						error: null,
						lockedAt: now,
						lockedBy: workerId,
						startedAt: now,
						status: "running",
					},
				},
				{ returnDocument: "after" }
			).exec();
			if (!claimed) {
				continue;
			}
			// Guard against a concurrent worker that claimed another job of the same server.
			const other = await ProvisionJob.exists({
				_id: { $ne: claimed._id },
				lockedAt: { $lte: now },
				serverId: claimed.serverId,
				status: "running",
			}).exec();
			if (other) {
				await ProvisionJob.updateOne(
					{ _id: claimed._id, status: "running" },
					{
						$inc: { attempts: -1 },
						$set: {
							lockedAt: null,
							lockedBy: null,
							startedAt: null,
							status: "queued",
						},
					}
				).exec();
				continue;
			}
			return claimed;
		}
		return null;
	}

	/**
	 * Requeue jobs left "running" by a crashed or restarted worker: everything
	 * locked by this host's previous process (when `hostPrefix` is given), or
	 * whose lock (refreshed by the owning worker's heartbeat) is older than `staleMs`.
	 */
	async recoverStale(
		hostPrefix: string | null,
		currentWorkerId: string,
		staleMs: number
	): Promise<number> {
		const cutoff = new Date(Date.now() - staleMs);
		const result = await ProvisionJob.updateMany(
			{
				$or: [
					...(hostPrefix
						? [{ lockedBy: { $regex: `^${escapeRegex(hostPrefix)}` } }]
						: []),
					{ lockedAt: { $lt: cutoff } },
				],
				lockedBy: { $ne: currentWorkerId },
				status: "running",
			},
			{
				$set: {
					lockedAt: null,
					lockedBy: null,
					runAfter: new Date(),
					status: "queued",
				},
			}
		).exec();
		return result.modifiedCount;
	}
}

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}
