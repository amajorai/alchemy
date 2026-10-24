import { hostname } from "node:os";

import { toScheduleDto, type UserSummary } from "@alchemy/db/dto";
import { isObjectIdString } from "@alchemy/db/ids";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { Schedule, type ScheduleDoc } from "@alchemy/db/models/schedule.model";
import type { ScheduleRunStatus } from "@alchemy/shared/schedules";

import { conflict, notFound, serviceUnavailable } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { logActivity } from "../services/activity";
import { creatorAccess, creatorMayRun } from "../services/schedule-access";
import { findUser } from "../services/users";
import { nextRun } from "./cron";
import {
	appendLog,
	DEFAULT_STEP_TIMINGS,
	runSteps,
	type StepDeps,
	type StepTimings,
} from "./steps";

const log = createLogger("scheduler");

const DEFAULT_TICK_MS = 15_000;
/** Run lock lease; refreshed by the heartbeat while the run is active. */
export const SCHEDULE_LEASE_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;
/** Publish + persist the log every N lines (and on every status change). */
const LOG_FLUSH_LINES = 10;
const MAX_CLAIMS_PER_TICK = 50;

export interface SchedulerOptions {
	instanceId?: string;
	leaseMs?: number;
	tickMs?: number;
	timings?: Partial<StepTimings>;
}

interface ActiveRun {
	abort: AbortController;
	done: Promise<void>;
}

/** Filter matching schedules whose lock is free (or expired). */
function unlocked(now: Date) {
	return {
		$or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
	};
}

/**
 * Runs scheduled tasks (F2). Each tick atomically claims due schedules
 * (one `findOneAndUpdate` per schedule: whoever sets `lockedBy` runs it),
 * advances `nextRunAt` at claim time so a crash never re-runs the same
 * slot, and releases the lock when the run finishes. Missed slots while
 * the control plane was down are not replayed; the next future slot runs.
 */
export class Scheduler {
	readonly instanceId: string;
	private readonly deps: StepDeps;
	private readonly tickMs: number;
	private readonly leaseMs: number;
	private readonly timings: StepTimings;
	private readonly active = new Map<string, ActiveRun>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private heartbeat: ReturnType<typeof setInterval> | null = null;
	private ticking = false;
	private closing = false;

	constructor(deps: StepDeps, options: SchedulerOptions = {}) {
		this.deps = deps;
		this.instanceId =
			options.instanceId ??
			`${hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
		this.tickMs = options.tickMs ?? DEFAULT_TICK_MS;
		this.leaseMs = options.leaseMs ?? SCHEDULE_LEASE_MS;
		this.timings = { ...DEFAULT_STEP_TIMINGS, ...options.timings };
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.closing = false;
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.error("scheduler tick failed", { error: errorMessage(error) })
			);
		}, this.tickMs);
		this.heartbeat = setInterval(
			() => {
				this.extendLeases().catch((error) =>
					log.warn("schedule lease refresh failed", {
						error: errorMessage(error),
					})
				);
			},
			Math.min(HEARTBEAT_MS, Math.max(1000, this.leaseMs / 4))
		);
		this.tick().catch(() => undefined);
	}

	/** Stop claiming; running runs are interrupted after their current step. */
	async stop(): Promise<void> {
		this.closing = true;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		for (const run of this.active.values()) {
			run.abort.abort();
		}
		await this.drain();
		if (this.heartbeat) {
			clearInterval(this.heartbeat);
			this.heartbeat = null;
		}
	}

	/** Wait for every active run (tests). */
	async drain(): Promise<void> {
		await Promise.allSettled([...this.active.values()].map((run) => run.done));
	}

	get runningCount(): number {
		return this.active.size;
	}

	/** Claim and start every due schedule. Returns the number started. */
	async tick(now = new Date()): Promise<number> {
		if (this.ticking || this.closing) {
			return 0;
		}
		this.ticking = true;
		let started = 0;
		try {
			for (let i = 0; i < MAX_CLAIMS_PER_TICK; i += 1) {
				const claimed = await this.claimDue(now);
				if (!claimed) {
					break;
				}
				this.launch(claimed);
				started += 1;
			}
			this.lastTickAt = new Date();
		} finally {
			this.ticking = false;
		}
		return started;
	}

	/**
	 * "Run now": claim with the same lock (without the `nextRunAt` condition)
	 * and execute in the background. 409 `busy` while a run holds the lock.
	 */
	async runNow(scheduleId: string, userId: string): Promise<ScheduleDoc> {
		if (!isObjectIdString(scheduleId)) {
			throw notFound("Schedule not found");
		}
		if (this.closing) {
			throw serviceUnavailable("The scheduler is shutting down, retry shortly");
		}
		const now = new Date();
		const claimed = await Schedule.findOneAndUpdate(
			{ _id: scheduleId, ...unlocked(now) },
			{
				$set: {
					lastRun: {
						finishedAt: null,
						log: "",
						startedAt: now,
						status: "running",
						trigger: "manual",
					},
					lockedBy: this.instanceId,
					lockedUntil: new Date(now.getTime() + this.leaseMs),
				},
			},
			{ returnDocument: "after" }
		).exec();
		if (!claimed) {
			if (await Schedule.exists({ _id: scheduleId }).exec()) {
				throw conflict("This schedule is already running", "busy");
			}
			throw notFound("Schedule not found");
		}
		this.launch(claimed, userId);
		return claimed;
	}

	/** Atomically claim the oldest due schedule (null when none is due). */
	private async claimDue(now: Date): Promise<ScheduleDoc | null> {
		const candidate = await Schedule.findOne({
			enabled: true,
			nextRunAt: { $lte: now },
			...unlocked(now),
		})
			.sort({ nextRunAt: 1 })
			.select({ cron: 1, nextRunAt: 1, timezone: 1 })
			.lean()
			.exec();
		if (!candidate) {
			return null;
		}
		let next: Date | null = null;
		try {
			next = nextRun(candidate.cron, candidate.timezone, now);
		} catch (error) {
			log.warn("invalid stored cron; disabling schedule", {
				error: errorMessage(error),
				scheduleId: candidate._id.toString(),
			});
		}
		return Schedule.findOneAndUpdate(
			{
				_id: candidate._id,
				enabled: true,
				nextRunAt: candidate.nextRunAt,
				...unlocked(now),
			},
			{
				$set: {
					lastRun: {
						finishedAt: null,
						log: "",
						startedAt: now,
						status: "running",
						trigger: "schedule",
					},
					lockedBy: this.instanceId,
					lockedUntil: new Date(now.getTime() + this.leaseMs),
					nextRunAt: next,
					...(next ? {} : { enabled: false }),
				},
			},
			{ returnDocument: "after" }
		).exec();
	}

	private launch(schedule: ScheduleDoc, manualUserId?: string): void {
		const id = schedule._id.toString();
		const abort = new AbortController();
		const done = this.execute(schedule, abort.signal, manualUserId)
			.catch((error) =>
				log.error("schedule run crashed", {
					error: errorMessage(error),
					scheduleId: id,
				})
			)
			.finally(() => this.active.delete(id));
		this.active.set(id, { abort, done });
	}

	/** Last completed tick (v3 H12 readiness); null before the first. */
	lastTickAt: Date | null = null;

	/** Tick interval (readiness: stale after 3x). */
	get intervalMs(): number {
		return this.tickMs;
	}

	private publish(
		doc: ScheduleDoc | null,
		creator: UserSummary | null = null
	): void {
		if (doc) {
			this.deps.bus.publish(doc.serverId.toString(), {
				schedule: toScheduleDto(doc, creator),
				type: "schedule",
			});
		}
	}

	/**
	 * v3 H6: before every run, the creator must still hold every permission
	 * the steps need. Otherwise the run is skipped with reason
	 * `creator_lost_permission`, the schedule disabled and the lock released.
	 * Returns true when the run may go ahead.
	 */
	private async checkCreator(
		schedule: ScheduleDoc,
		creator: UserSummary | null
	): Promise<boolean> {
		const server = await GameServer.findById(schedule.serverId)
			.select({ status: 1, userId: 1 })
			.lean()
			.exec();
		// A missing server is reported by the steps ("Server no longer exists").
		if (!server) {
			return true;
		}
		const access = await creatorAccess(server, schedule.userId);
		if (creatorMayRun(access, schedule.steps)) {
			return true;
		}
		const message = `Skipped and disabled: ${creator?.name ?? "the creator"} no longer has the permissions this schedule needs`;
		const skipped = await Schedule.findOneAndUpdate(
			{ _id: schedule._id, lockedBy: this.instanceId },
			{
				$set: {
					enabled: false,
					"lastRun.finishedAt": new Date(),
					"lastRun.log": message,
					"lastRun.reason": "creator_lost_permission",
					"lastRun.status": "skipped",
					lockedBy: null,
					lockedUntil: null,
					nextRunAt: null,
				},
			},
			{ returnDocument: "after" }
		).exec();
		this.publish(skipped, creator);
		await logActivity({
			message: `Schedule "${schedule.name}" disabled: its creator lost the permissions to run it`,
			metadata: {
				createdBy: schedule.userId,
				reason: "creator_lost_permission",
				scheduleId: schedule._id.toString(),
				status: "skipped",
			},
			serverId: schedule.serverId.toString(),
			type: "schedule.disabled",
			userId: null,
		});
		return false;
	}

	private async execute(
		schedule: ScheduleDoc,
		signal: AbortSignal,
		manualUserId?: string
	): Promise<void> {
		const id = schedule._id;
		const serverId = schedule.serverId.toString();
		const trigger = schedule.lastRun?.trigger ?? "schedule";
		let text = "";
		let pendingLines = 0;
		let flushing: Promise<void> = Promise.resolve();
		const creator = await findUser(schedule.userId);
		if (!(await this.checkCreator(schedule, creator))) {
			return;
		}
		this.publish(schedule, creator);

		const flush = () => {
			const snapshot = text;
			flushing = flushing.then(async () => {
				const doc = await Schedule.findOneAndUpdate(
					{ _id: id, lockedBy: this.instanceId },
					{ $set: { "lastRun.log": snapshot } },
					{ returnDocument: "after" }
				).exec();
				this.publish(doc, creator);
			});
			return flushing;
		};

		const outcome = await runSteps(
			{
				deps: this.deps,
				log: (line) => {
					text = appendLog(text, line);
					pendingLines += 1;
					if (pendingLines >= LOG_FLUSH_LINES) {
						pendingLines = 0;
						flush().catch(() => undefined);
					}
				},
				signal,
				timings: this.timings,
			},
			{
				id: id.toString(),
				name: schedule.name,
				onlyWhenEmpty: schedule.onlyWhenEmpty,
				serverId,
				steps: schedule.steps,
				timezone: schedule.timezone,
			}
		);
		await flushing.catch(() => undefined);
		const status: ScheduleRunStatus = outcome.status;
		const finished = await Schedule.findOneAndUpdate(
			{ _id: id, lockedBy: this.instanceId },
			{
				$set: {
					"lastRun.finishedAt": new Date(),
					"lastRun.log": text,
					"lastRun.status": status,
					lockedBy: null,
					lockedUntil: null,
				},
			},
			{ returnDocument: "after" }
		).exec();
		if (!finished) {
			log.warn("schedule lock lost before the run finished", {
				scheduleId: id.toString(),
			});
		}
		this.publish(finished, creator);
		await logActivity({
			message: `Schedule "${schedule.name}" ${status}${trigger === "manual" ? " (run now)" : ""}`,
			metadata: {
				createdBy: schedule.userId,
				scheduleId: id.toString(),
				status,
				trigger,
				...(manualUserId ? { triggeredBy: manualUserId } : {}),
			},
			serverId,
			type: "schedule.run",
			userId: null,
		});
	}

	/** Refresh the lease of every run this instance holds. */
	private async extendLeases(): Promise<void> {
		if (this.active.size === 0) {
			return;
		}
		await Schedule.updateMany(
			{ _id: { $in: [...this.active.keys()] }, lockedBy: this.instanceId },
			{ $set: { lockedUntil: new Date(Date.now() + this.leaseMs) } }
		).exec();
	}
}
