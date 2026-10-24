import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	ProvisionJob,
	type ProvisionJobContext,
	type ProvisionJobDoc,
	type ProvisionJobFields,
} from "@alchemy/db/models/provision-job.model";
import type { ProvisionAction } from "@alchemy/shared/api";
import { JOB_PRIORITY } from "@alchemy/shared/fleet";
import type { Types } from "mongoose";

/** A job loaded without its log (`list`). */
export type ProvisionJobLean = Omit<ProvisionJobFields, "log"> & {
	_id: Types.ObjectId;
};

export const DEFAULT_MAX_ATTEMPTS = 3;

export interface EnqueueOptions {
	/** Why the job exists (e.g. `{ reason: "plan_change", from, to }`). */
	context?: ProvisionJobContext;
	maxAttempts?: number;
	/** v4 F4: default `JOB_PRIORITY.interactive`, background for hibernate / network jobs. */
	priority?: number;
	/** v4 F4: the fleet rollout queuing the job. */
	rolloutId?: Types.ObjectId | null;
	runAfter?: Date;
	/** v4: "network" = DNS / firewall / ports only (a `redeploy`). */
	scope?: "network" | null;
}

/** Default priority of a job (v4 F4). */
export function defaultJobPriority(
	action: ProvisionAction,
	scope: "network" | null
): number {
	return action === "hibernate" || scope === "network"
		? JOB_PRIORITY.background
		: JOB_PRIORITY.interactive;
}

/** `list()`'s query (uses the {serverId, createdAt} index). */
export function jobListQuery(serverId: string, limit: number) {
	return ProvisionJob.find({ serverId: toObjectId(serverId) })
		.sort({ createdAt: -1 })
		.limit(limit)
		.select({ log: 0 });
}

/** `claimNext()`'s candidate query (uses the {status, createdAt} index). */
export function claimCandidatesQuery(busy: readonly Types.ObjectId[]) {
	return ProvisionJob.find({
		serverId: { $nin: busy },
		status: "queued",
	})
		.sort({ createdAt: 1 })
		.limit(500)
		.select({
			_id: 1,
			action: 1,
			createdAt: 1,
			priority: 1,
			runAfter: 1,
			serverId: 1,
		});
}

interface ClaimCandidate {
	_id: Types.ObjectId;
	action?: ProvisionAction;
	createdAt: Date;
	priority?: number | null;
	runAfter: Date;
	serverId: Types.ObjectId;
}

/**
 * v4 F4: the head (oldest queued job) of every server, runnable now, in
 * claim order `{priority, runAfter, createdAt}`. Per-server order is kept:
 * only heads are eligible.
 */
export function orderClaimCandidates(
	candidates: readonly ClaimCandidate[],
	now: Date,
	/** v5 M3: only heads with these actions (null = all). */
	actions: readonly ProvisionAction[] | null = null
): ClaimCandidate[] {
	const heads = new Map<string, ClaimCandidate>();
	for (const candidate of candidates) {
		const key = candidate.serverId.toString();
		if (!heads.has(key)) {
			heads.set(key, candidate);
		}
	}
	return [...heads.values()]
		.filter(
			(candidate) =>
				candidate.runAfter <= now &&
				(actions === null ||
					(candidate.action !== undefined &&
						actions.includes(candidate.action)))
		)
		.sort(
			(a, b) =>
				(a.priority ?? 0) - (b.priority ?? 0) ||
				a.runAfter.getTime() - b.runAfter.getTime() ||
				a.createdAt.getTime() - b.createdAt.getTime()
		);
}

/** v5 H3: `context.reason` of a hibernate queued by idle auto-hibernate. */
export const IDLE_HIBERNATE_REASON = "idle_hibernate";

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
		const scope = options.scope ?? null;
		// A queued full job applies the whole stack, network settings included.
		const existing = await ProvisionJob.findOne(
			scope === "network"
				? { serverId: toObjectId(serverId), status: "queued" }
				: {
						action,
						scope: { $ne: "network" },
						serverId: toObjectId(serverId),
						status: "queued",
					}
		)
			.select("-log")
			.exec();
		if (existing) {
			let changed = false;
			if (options.context && !existing.context) {
				existing.context = options.context;
				changed = true;
			}
			// v4 F11: a rollout counts the queued job it was merged into.
			if (options.rolloutId && !existing.rolloutId) {
				existing.rolloutId = options.rolloutId;
				changed = true;
			}
			if (changed) {
				await existing.save();
			}
			return existing;
		}
		return ProvisionJob.create({
			action,
			context: options.context ?? null,
			maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
			priority: options.priority ?? defaultJobPriority(action, scope),
			rolloutId: options.rolloutId ?? null,
			runAfter: options.runAfter ?? new Date(),
			scope,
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

	/** Newest jobs of a server, without their logs (v3 H8). */
	list(serverId: string, limit = 20): Promise<ProvisionJobLean[]> {
		return jobListQuery(serverId, limit).lean<ProvisionJobLean[]>().exec();
	}

	/** One job of a server with its full (redacted) log; null when unknown. */
	findForServer(
		serverId: string,
		jobId: string
	): Promise<(ProvisionJobFields & { _id: Types.ObjectId }) | null> {
		if (!isObjectIdString(jobId)) {
			return Promise.resolve(null);
		}
		return ProvisionJob.findOne({
			_id: toObjectId(jobId),
			serverId: toObjectId(serverId),
		})
			.lean<ProvisionJobFields & { _id: Types.ObjectId }>()
			.exec();
	}

	/**
	 * Atomically claim the next runnable job: the oldest queued job of a server
	 * that has no running job, whose `runAfter` has passed. Only the oldest
	 * queued job of each server is eligible so actions keep their order.
	 */
	async claimNext(
		workerId: string,
		now = new Date(),
		/** v5 M3: claim only these actions (low Hetzner API budget). */
		actions: readonly ProvisionAction[] | null = null
	): Promise<ProvisionJobDoc | null> {
		const busy = await ProvisionJob.distinct("serverId", {
			status: "running",
		}).exec();
		const candidates = await claimCandidatesQuery(busy)
			.lean<ClaimCandidate[]>()
			.exec();
		for (const candidate of orderClaimCandidates(candidates, now, actions)) {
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
