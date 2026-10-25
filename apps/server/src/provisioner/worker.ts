import { hostname } from "node:os";

import { jobLogTail, toJobSummaryDto } from "@alchemy/db/dto";
import {
	GameServer,
	type GameServerFields,
	type VmRoundUp,
} from "@alchemy/db/models/game-server.model";
import {
	FAILED_JOB_RETENTION_MS,
	ProvisionJob,
	type ProvisionJobDoc,
} from "@alchemy/db/models/provision-job.model";
import type { ProvisionAction } from "@alchemy/shared/api";
import {
	DEFAULT_PROVISIONER_GLOBAL_CONCURRENCY,
	HOST_KEY_MISMATCH_CODE,
} from "@alchemy/shared/fleet";
import type {
	PrepareShutdownReason,
	PrepareShutdownResult,
} from "@alchemy/shared/protocol";
import type { UpdateQuery } from "mongoose";

import { createLogger, errorMessage } from "../lib/logger";
import { generateAgentToken, hashToken } from "../lib/tokens";
import { countFinishedJob } from "../observability/counters";
import type { ServerBus } from "../realtime/bus";
import { logActivity } from "../services/activity";
import { PLAN_CHANGE_REASON } from "../services/plan-change";
import type { ServerStore } from "../services/server-store";
import { releaseWakerReservation } from "../services/wakers";
import type { TunnelHub } from "../tunnel/hub";
import {
	acquireProvisionerSlot,
	bindProvisionerSlot,
	clearHetznerBackoff,
	hetznerBackoffUntil,
	recordHetznerRateLimit,
	releaseProvisionerSlot,
	renewProvisionerSlots,
} from "./capacity";
import { ALCHEMY_TIMEOUT_MS } from "./drivers/alchemy";
import {
	type DriverResult,
	type DriverServer,
	hibernatedForStack,
	type ProvisionDriver,
} from "./drivers/types";
import {
	classifyJobError,
	isAccountLimitError,
	isNoStockError,
} from "./error-class";
import { JobLog, Redactor } from "./job-log";
import {
	RUNNING_STATUS,
	retryDelayMs,
	runningMessage,
	startsVm,
	statusAfterFailure,
	statusAfterSuccess,
} from "./lifecycle";
import { IDLE_HIBERNATE_REASON, type JobQueue } from "./queue";

const log = createLogger("provisioner");

const POLL_INTERVAL_MS = 2000;
const GRACEFUL_STOP_TIMEOUT_MS = 90_000;
const STOP_POLL_MS = 2000;
const STOPPED_STATES = new Set<string>(["stopped", "crashed"]);
const STALE_JOB_MS = ALCHEMY_TIMEOUT_MS + 5 * 60_000;
/** Running jobs refresh `lockedAt` this often... */
const HEARTBEAT_MS = 30_000;
/** ...so a lock older than this belongs to a dead worker (swept while running). */
const HEARTBEAT_STALE_MS = 10 * 60_000;
/** How often a live worker sweeps jobs abandoned by dead workers. */
const SWEEP_INTERVAL_MS = 60_000;
const MAX_CONCURRENT_JOBS = 4;
const MINUTE_MS = 60_000;
/** v6 M1: how long a finished redeploy waits for its agent to restart the game. */
const REDEPLOY_RESTART_WAIT_MS = 10 * MINUTE_MS;
/**
 * v5 B3: a wake that finds no Hetzner stock retries the same type after
 * these delays, then falls back to a CPX type with the same RAM (and
 * keeps retrying hourly while nothing is in stock).
 */
export const CAPACITY_WAKE_DELAYS_MS = [
	5 * MINUTE_MS,
	15 * MINUTE_MS,
	60 * MINUTE_MS,
] as const;

/** Delay before capacity retry `attempt` (1-based); hourly after the ladder. */
export function capacityRetryDelayMs(attempt: number): number {
	return (
		CAPACITY_WAKE_DELAYS_MS[attempt - 1] ??
		CAPACITY_WAKE_DELAYS_MS.at(-1) ??
		60 * MINUTE_MS
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface GracefulStopOptions {
	pollMs?: number;
	timeoutMs?: number;
}

/**
 * Ask the agent to stop the game and wait until `status.get` reports
 * stopped/crashed. The agent answers `power.stop` after a short grace window
 * while the game may still be saving, so poll the real state before the VM is
 * hibernated or deleted. Returns false on timeout, abort or agent offline.
 */
export async function stopGameGracefully(
	hub: Pick<TunnelHub, "call" | "isConnected">,
	serverId: string,
	signal: AbortSignal,
	{
		pollMs = STOP_POLL_MS,
		timeoutMs = GRACEFUL_STOP_TIMEOUT_MS,
	}: GracefulStopOptions = {}
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	await hub.call(serverId, "power.stop", {}, { timeoutMs });
	while (Date.now() < deadline && !signal.aborted) {
		if (!hub.isConnected(serverId)) {
			return false;
		}
		const status = await hub.call(
			serverId,
			"status.get",
			{},
			{ timeoutMs: Math.max(1000, deadline - Date.now()) }
		);
		if (STOPPED_STATES.has(status.state)) {
			return true;
		}
		await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
	}
	return false;
}

/**
 * v6 M1: the `host.prepareShutdown` reason of a job that deletes (or may
 * replace) the VM, or null. Network jobs never touch the VM.
 */
export function prepareShutdownReason(
	job: Pick<ProvisionJobDoc, "action" | "context" | "scope">
): PrepareShutdownReason | null {
	if (job.scope === "network") {
		return null;
	}
	switch (job.action) {
		case "hibernate":
			return job.context?.reason === PLAN_CHANGE_REASON
				? "plan_change"
				: "hibernate";
		case "destroy":
			return "destroy";
		case "redeploy":
			return "redeploy";
		default:
			return null;
	}
}

type ShutdownHub = Pick<TunnelHub, "call" | "isConnected"> &
	Partial<Pick<TunnelHub, "hasFeature">>;

/** What {@link prepareVmShutdown} did. */
export type PrepareShutdownOutcome =
	/** The agent ran it (or may still be running it after an error): cancel on failure. */
	| { called: true; result: PrepareShutdownResult | null }
	/** Not called: agent offline or without the feature. */
	| { called: false; reason: "offline" | "unsupported" };

function describePrepareResult(result: PrepareShutdownResult): string {
	const steps = [
		result.stoppedGame ? "game stopped" : "game was not running",
		result.synced ? "synced" : "sync failed",
		result.unmounted ? "data volume unmounted" : "data volume still mounted",
	];
	return `${steps.join(", ")} in ${result.durationMs} ms`;
}

/**
 * v6 M1: ask the agent to get the VM ready for deletion (stop the game,
 * sync, unmount the Volume) when it advertises "prepare-shutdown". Best
 * effort: an error or timeout is logged and the job goes on. A redeploy
 * may keep the VM (only the agent restarts, without remounting), so it
 * never unmounts.
 */
export async function prepareVmShutdown(
	hub: ShutdownHub,
	serverId: string,
	reason: PrepareShutdownReason,
	line: (text: string) => void
): Promise<PrepareShutdownOutcome> {
	if (!hub.isConnected(serverId)) {
		line("prepare-shutdown skipped: the agent is not connected.");
		return { called: false, reason: "offline" };
	}
	if (!hub.hasFeature?.(serverId, "prepare-shutdown")) {
		line(
			"prepare-shutdown skipped: the agent does not support it (older agent)."
		);
		return { called: false, reason: "unsupported" };
	}
	line(`Preparing the VM for shutdown (${reason})…`);
	try {
		const result = await hub.call(serverId, "host.prepareShutdown", {
			reason,
			unmount: reason !== "redeploy",
		});
		line(`prepare-shutdown: ${describePrepareResult(result)}.`);
		return { called: true, result };
	} catch (error) {
		line(`prepare-shutdown failed (${errorMessage(error)}); continuing.`);
		return { called: true, result: null };
	}
}

/**
 * v6 M1: the job failed while the VM may still exist: undo
 * `host.prepareShutdown` so the agent remounts and accepts commands again
 * (it is not left shutting down across retries). Best effort.
 */
export async function cancelVmShutdown(
	hub: ShutdownHub,
	serverId: string,
	line: (text: string) => void,
	options: { restartGame?: boolean } = {}
): Promise<void> {
	if (!hub.isConnected(serverId)) {
		line("cancel-shutdown skipped: the agent is not connected (VM gone).");
		return;
	}
	try {
		const result = await hub.call(serverId, "host.cancelShutdown", {});
		line(
			`cancel-shutdown: ${result.remounted ? "data volume remounted" : "nothing to remount"}.`
		);
	} catch (error) {
		line(`cancel-shutdown failed (${errorMessage(error)}).`);
		return;
	}
	// The agent leaves the game stopped; start it again when the server
	// should keep running (a failed redeploy), not for a hibernate/destroy.
	if (!options.restartGame) {
		line("The game stays stopped.");
		return;
	}
	try {
		await hub.call(serverId, "power.start", {});
		line("Game started again.");
	} catch (error) {
		line(`Starting the game again failed (${errorMessage(error)}).`);
	}
}

/** v5 B3: capacity handling of wakes (alchemy driver). */
export interface CapacityWakeHooks {
	/** A CPX type with the plan's RAM in stock in the server's location, or null. */
	fallbackServerType: (server: DriverServer) => Promise<string | null>;
	/** A fallback wake was started: log it as a loss and alert operators. */
	onFallback: (info: {
		fallbackType: string;
		location: string;
		planId: string;
		serverId: string;
	}) => Promise<void>;
}

/** v5 M3: the Hetzner API request budget. */
export interface ProvisionerBudget {
	admittedActions: () => readonly ProvisionAction[] | null;
	isStale: () => boolean;
	/** Re-read the budget (one cheap Hetzner request). */
	refresh: () => Promise<void>;
}

/** v7 L5: what operators are told about a host key mismatch. */
export interface HostKeyMismatchInfo {
	action: ProvisionAction;
	jobId: string;
	message: string;
	serverId: string;
}

export interface ProvisionerDeps {
	/** v5 M3: admit only wakes while the Hetzner budget is low. */
	budget?: ProvisionerBudget | null;
	bus: ServerBus;
	/** v5 B3: capacity backoff and CPX fallback of wakes. */
	capacity?: CapacityWakeHooks | null;
	driver: ProvisionDriver;
	/**
	 * v4 F4: jobs running at once across every API instance
	 * (PROVISIONER_GLOBAL_CONCURRENCY, `provisioner_slots` leases).
	 * Default: DEFAULT_PROVISIONER_GLOBAL_CONCURRENCY.
	 */
	globalConcurrency?: number;
	hub: Pick<
		TunnelHub,
		"call" | "disconnect" | "isConnected" | "waitForConnection"
	> &
		/** v6 M1: "prepare-shutdown" detection (absent: never called). */
		Partial<Pick<TunnelHub, "hasFeature">>;
	/** v5 M3: jobs this instance runs at once (PROVISIONER_MAX_CONCURRENT_JOBS). */
	maxConcurrentJobs?: number;
	/**
	 * v7 L5: a job failed on a pinned SSH host key mismatch (possible
	 * on-path attacker or a replaced VM): alert operators (watchdog sender).
	 */
	onHostKeyMismatch?: (info: HostKeyMismatchInfo) => Promise<void>;
	queue: JobQueue;
	/**
	 * Platform secrets redacted from job logs and errors (v3 H7): HCLOUD
	 * tokens, DATABASE_URL, WAKER_TOKEN, ALCHEMY_STATE_URL. Each job's agent
	 * token is added automatically.
	 */
	secrets?: readonly (string | null | undefined)[];
	store: ServerStore;
}

/**
 * v2 fields set by a successful job: the waker the Floating IP points at
 * (F1; only a hibernate keeps one) and the end of a plan change (F6).
 * Every successful job applies the plan in force (wake / redeploy / deploy
 * boot `planId`'s server type; a hibernate leaves it for the next wake), so
 * only the first hibernate of a plan change keeps `pendingPlanId`. That also
 * clears the marker when a context-less job superseded the change.
 */
export function v2SuccessFields(
	job: Pick<ProvisionJobDoc, "action" | "context">,
	result: DriverResult
): Record<string, unknown> {
	const set: Record<string, unknown> = {
		wakerServerId:
			job.action === "hibernate" ? (result.wakerServerId ?? null) : null,
	};
	const { context } = job;
	const midPlanChange =
		context?.reason === PLAN_CHANGE_REASON && context.final !== true;
	if (!midPlanChange) {
		set.pendingPlanId = null;
	}
	return set;
}

/**
 * v4: whether a job rotates the agent token. Destroys never do; network
 * jobs only when the stack re-applies a running VM's agent.
 */
export function rotatesToken(
	job: Pick<ProvisionJobDoc, "action" | "scope">,
	server: Pick<DriverServer, "desiredState" | "status">,
	driver: Pick<ProvisionDriver, "networkJobsRedeployAgent">
): boolean {
	if (job.action === "destroy") {
		return false;
	}
	if (job.scope !== "network") {
		return true;
	}
	return (
		driver.networkJobsRedeployAgent === true && !hibernatedForStack(server)
	);
}

/** Server fields while a job runs (a network job keeps the status). */
function runningFields(
	job: Pick<ProvisionJobDoc, "action" | "attempts" | "maxAttempts" | "scope">,
	nextTokenHash: string | null
): Record<string, unknown> {
	return {
		...(nextTokenHash ? { agentTokenHashNext: nextTokenHash } : {}),
		...(job.scope === "network"
			? { statusMessage: "Applying network changes" }
			: {
					status: RUNNING_STATUS[job.action],
					statusMessage: runningMessage(
						job.action,
						job.attempts,
						job.maxAttempts
					),
				}),
	};
}

/** Poll interval of the job queue (health: stale after 3x, v3 H12). */
export const PROVISIONER_POLL_INTERVAL_MS = POLL_INTERVAL_MS;

/** A destroyed server's vanity label is free again (v4 F5). */
function releasedLabel(
	action: ProvisionJobDoc["action"]
): UpdateQuery<GameServerFields> {
	return action === "destroy" ? { $unset: { subdomain: "" } } : {};
}

/**
 * Fields of a destroyed server. v4 F5: the stage (with the label's DNS
 * records) is gone, so its custom domains are released (and the vanity
 * label is unset) for other servers.
 */
function destroyedFields(now: Date): Record<string, unknown> {
	return {
		customDomains: [],
		deletedAt: now,
		desiredState: "deleted",
		localPort: null,
		"publicStatus.enabled": false,
	};
}

/** Address and Hetzner fields a successful job reported. */
function driverResultFields(result: DriverResult): Record<string, unknown> {
	const set: Record<string, unknown> = {};
	for (const key of ["ipv4", "ipv6", "hostname"] as const) {
		if (result[key] !== undefined) {
			set[key] = result[key];
		}
	}
	for (const [key, value] of Object.entries(result.hetzner ?? {})) {
		set[`hetzner.${key}`] = value;
	}
	return set;
}

/**
 * v7 L5: a pinned host key mismatch is never retried (the next attempt
 * would talk to the same host); logged with HOST_KEY_MISMATCH_CODE.
 */
function hostKeyMismatchHit(
	job: Pick<ProvisionJobDoc, "action" | "serverId">,
	jobLog: Pick<JobLog, "line">,
	message: string
): boolean {
	if (!message.includes(HOST_KEY_MISMATCH_CODE)) {
		return false;
	}
	jobLog.line(
		"SSH host key mismatch: not retrying. Check the VM before redeploying (see the host key runbook)."
	);
	log.error("ssh host key mismatch in a provision job", {
		action: job.action,
		code: HOST_KEY_MISMATCH_CODE,
		serverId: job.serverId.toString(),
	});
	return true;
}

/** v5 B3: a hit account limit does not free itself; never retry it. */
function accountLimitHit(
	job: Pick<ProvisionJobDoc, "action" | "serverId">,
	jobLog: Pick<JobLog, "line">,
	message: string
): boolean {
	if (!isAccountLimitError(message)) {
		return false;
	}
	jobLog.line(
		"Hetzner account limit reached: not retrying (raise the limit, then retry)"
	);
	log.error("hetzner account limit hit by a provision job", {
		action: job.action,
		serverId: job.serverId.toString(),
	});
	return true;
}

/**
 * v5 H3/B3: VM lifetime fields after a successful job. A VM-starting job
 * records `vmCreatedAt` (the job's start) when no VM was recorded; a job
 * that removes the VM (hibernate, destroy) clears it, the capacity
 * fallback type and wait, and queues the whole-hour round-up of the
 * ended lifetime for the usage meter (usage billing only).
 */
export function vmLifetimeFields(
	job: Pick<ProvisionJobDoc, "action" | "scope" | "startedAt"> &
		Partial<Pick<ProvisionJobDoc, "context" | "createdAt">>,
	server:
		| (Pick<
				GameServerFields,
				"billing" | "planId" | "userId" | "vmCreatedAt"
		  > & { _id: { toString: () => string } })
		| null,
	now = new Date()
): { roundUp: VmRoundUp | null; set: Record<string, unknown> } {
	if (!server || job.scope === "network") {
		return { roundUp: null, set: {} };
	}
	if (startsVm(job.action)) {
		return {
			roundUp: null,
			set: {
				vmCreatedAt: server.vmCreatedAt ?? job.startedAt ?? now,
				...(job.action === "wake" ? { wakeCapacity: null } : {}),
			},
		};
	}
	const set = {
		serverTypeOverride: null,
		vmCreatedAt: null,
		wakeCapacity: null,
	};
	const createdAt = server.vmCreatedAt ? new Date(server.vmCreatedAt) : null;
	if (!createdAt || server.billing?.mode !== "usage") {
		return { roundUp: null, set };
	}
	const context = job.context ?? null;
	// A plan change already wrote the target to `planId`: the VM that ended
	// ran the plan it came from.
	const from =
		context?.reason === PLAN_CHANGE_REASON && typeof context.from === "string"
			? context.from
			: null;
	return {
		roundUp: {
			createdAt,
			endedAt: roundUpEnd(job, createdAt, now),
			id: `${server._id.toString()}:vm:${createdAt.getTime()}`,
			planId: from ?? server.planId,
			userId: server.userId,
		},
		set,
	};
}

const HOUR_MS = 60 * 60_000;

/**
 * v5 H3: when the ended VM's lifetime stops for its whole-hour round-up.
 * An idle auto-hibernate is billed up to the end of the started hour in
 * which it was decided (enqueued just before the hour ends), so the time
 * the hibernate job takes cannot push the bill into another hour. Other
 * jobs end at `now`.
 */
function roundUpEnd(
	job: Partial<Pick<ProvisionJobDoc, "context" | "createdAt">>,
	createdAt: Date,
	now: Date
): Date {
	if (job.context?.reason !== IDLE_HIBERNATE_REASON || !job.createdAt) {
		return now;
	}
	const decidedAfter = new Date(job.createdAt).getTime() - createdAt.getTime();
	const hours = Math.max(1, Math.ceil(decidedAfter / HOUR_MS));
	const hourEnd = createdAt.getTime() + hours * HOUR_MS;
	return new Date(Math.min(now.getTime(), hourEnd));
}

/** Polls the Mongo job queue and runs jobs through the configured driver. */
export class ProvisionerWorker {
	readonly workerId: string;
	/** Last completed queue poll (v3 H12 readiness); null before the first. */
	lastTickAt: Date | null = null;
	private draining = false;
	private readonly redactor: Redactor;
	private readonly hostPrefix: string;
	private readonly deps: ProvisionerDeps;
	private timer: ReturnType<typeof setInterval> | null = null;
	private ticking = false;
	private readonly active = new Map<
		string,
		{ abort: AbortController; done: Promise<void>; slot: number }
	>();
	private stopped = false;
	private lastHeartbeat = Date.now();
	private lastSweep = Date.now();

	constructor(deps: ProvisionerDeps) {
		this.deps = deps;
		this.redactor = new Redactor(deps.secrets ?? []);
		this.hostPrefix = `${hostname()}:`;
		this.workerId = `${this.hostPrefix}${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
	}

	async start(): Promise<void> {
		this.stopped = false;
		this.draining = false;
		const recovered = await this.deps.queue.recoverStale(
			this.hostPrefix,
			this.workerId,
			STALE_JOB_MS
		);
		if (recovered > 0) {
			log.warn("requeued interrupted provision jobs", { count: recovered });
		}
		await this.recoverDriver();
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.error("tick failed", { error: errorMessage(error) })
			);
		}, POLL_INTERVAL_MS);
		this.tick().catch(() => undefined);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		for (const { abort } of this.active.values()) {
			abort.abort();
		}
		await Promise.allSettled([...this.active.values()].map((a) => a.done));
	}

	get runningJobs(): number {
		return this.active.size;
	}

	/** Queue poll interval (readiness: stale after 3x). */
	get intervalMs(): number {
		return POLL_INTERVAL_MS;
	}

	/** True once `drain()` was called: no new jobs are claimed (v3 H12). */
	get isDraining(): boolean {
		return this.draining;
	}

	/**
	 * Graceful shutdown (v3 H12, SIGTERM): stop claiming, wait up to
	 * `timeoutMs` for running jobs (an `alchemy deploy` killed mid-apply
	 * leaves orphaned resources), then abort the rest; aborted jobs are
	 * requeued without counting the attempt.
	 */
	async drain(timeoutMs: number): Promise<{ aborted: number }> {
		// The poll timer keeps running: tick() claims nothing while draining but
		// still heartbeats the running jobs, so another instance's sweep does
		// not take them over mid-apply. stop() clears it at the end.
		this.draining = true;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		const outcome = await Promise.race([
			this.settle().then(() => "settled" as const),
			timedOut,
		]);
		if (timer) {
			clearTimeout(timer);
		}
		const aborted = outcome === "timeout" ? this.active.size : 0;
		if (aborted > 0) {
			log.warn("drain timed out; aborting running provision jobs", {
				aborted,
				timeoutMs,
			});
		}
		await this.stop();
		return { aborted };
	}

	/** Claim and start as many jobs as capacity allows. Returns the number started. */
	async tick(): Promise<number> {
		if (this.ticking || this.stopped) {
			return 0;
		}
		this.ticking = true;
		let started = 0;
		try {
			await this.maintainLocks();
			// v4 F4: a Hetzner 429 pauses claiming platform-wide.
			const backoff =
				this.deps.driver.name === "alchemy"
					? await hetznerBackoffUntil()
					: null;
			const actions = await this.admittedActions();
			const maxJobs = this.deps.maxConcurrentJobs ?? MAX_CONCURRENT_JOBS;
			while (!(this.draining || backoff) && this.active.size < maxJobs) {
				const slot = await acquireProvisionerSlot(
					this.workerId,
					this.deps.globalConcurrency ?? DEFAULT_PROVISIONER_GLOBAL_CONCURRENCY
				);
				if (slot === null) {
					break;
				}
				const job = await this.deps.queue.claimNext(
					this.workerId,
					new Date(),
					actions
				);
				if (!job) {
					await releaseProvisionerSlot(slot, this.workerId);
					break;
				}
				const abort = new AbortController();
				const id = job._id.toString();
				await bindProvisionerSlot(slot, this.workerId, id);
				const done = this.runJob(job, abort.signal)
					.catch((error) => this.releaseCrashed(job, error))
					.finally(() => {
						this.active.delete(id);
						releaseProvisionerSlot(slot, this.workerId).catch(() => undefined);
					});
				this.active.set(id, { abort, done, slot });
				started += 1;
			}
			this.lastTickAt = new Date();
		} finally {
			this.ticking = false;
		}
		return started;
	}

	/** v5 M3: actions the Hetzner API budget admits (null = all). */
	private async admittedActions(): Promise<readonly ProvisionAction[] | null> {
		const { budget } = this.deps;
		if (!budget) {
			return null;
		}
		if (budget.isStale()) {
			await budget.refresh().catch((error) =>
				log.warn("hetzner budget refresh failed", {
					error: errorMessage(error),
				})
			);
		}
		return budget.admittedActions();
	}

	/** Heartbeat this worker's running jobs and periodically requeue abandoned ones. */
	private async maintainLocks(): Promise<void> {
		const now = Date.now();
		if (now - this.lastHeartbeat >= HEARTBEAT_MS) {
			this.lastHeartbeat = now;
			if (this.active.size > 0) {
				await renewProvisionerSlots(
					this.workerId,
					[...this.active.values()].map((entry) => entry.slot)
				);
				await ProvisionJob.updateMany(
					{
						_id: { $in: [...this.active.keys()] },
						lockedBy: this.workerId,
						status: "running",
					},
					{ $set: { lockedAt: new Date(now) } }
				).exec();
			}
		}
		// A draining instance claims nothing, so it leaves requeueing others'
		// abandoned jobs to the instances that will run them.
		if (!this.draining && now - this.lastSweep >= SWEEP_INTERVAL_MS) {
			this.lastSweep = now;
			const recovered = await this.deps.queue.recoverStale(
				null,
				this.workerId,
				HEARTBEAT_STALE_MS
			);
			if (recovered > 0) {
				log.warn("requeued abandoned provision jobs", { count: recovered });
			}
		}
	}

	/** runJob threw outside the driver (e.g. a Mongo blip): never leave the job "running". */
	private async releaseCrashed(
		job: ProvisionJobDoc,
		error: unknown
	): Promise<void> {
		const message = this.redactor.redact(errorMessage(error));
		log.error("job crashed", { error: message, jobId: job._id.toString() });
		const released = {
			lockedAt: null,
			lockedBy: null,
			runAfter: new Date(),
			status: "queued",
		};
		let set: Record<string, unknown>;
		if (this.stopped) {
			// Shutdown: requeue without counting the attempt.
			set = released;
		} else if (job.attempts < job.maxAttempts) {
			set = {
				...released,
				error: message,
				runAfter: new Date(Date.now() + retryDelayMs(job.attempts)),
			};
		} else {
			const finishedAt = new Date();
			set = {
				error: message,
				errorClass: classifyJobError(message),
				failedExpiresAt: new Date(
					finishedAt.getTime() + FAILED_JOB_RETENTION_MS
				),
				finishedAt,
				lockedAt: null,
				lockedBy: null,
				status: "failed",
			};
		}
		await ProvisionJob.updateOne(
			// No-op when finish()/applyFailure already moved the job on.
			{ _id: job._id, lockedBy: this.workerId, status: "running" },
			{
				$set: set,
				...(this.stopped ? { $inc: { attempts: -1 } } : {}),
			}
		)
			.exec()
			.catch((releaseError) =>
				log.error("could not release crashed job", {
					error: errorMessage(releaseError),
					jobId: job._id.toString(),
				})
			);
	}

	/**
	 * Filter for writes to a job this worker runs: a no-op once another
	 * instance requeued and claimed it (lost lock), so a stale worker never
	 * overwrites the new owner's status or log.
	 */
	private ownedBy(job: ProvisionJobDoc) {
		return {
			_id: job._id,
			lockedBy: this.workerId,
			status: "running" as const,
		};
	}

	/** Wait for every running job (tests; `drain()` also stops claiming). */
	async settle(): Promise<void> {
		await Promise.allSettled([...this.active.values()].map((a) => a.done));
	}

	async runJob(job: ProvisionJobDoc, signal: AbortSignal): Promise<void> {
		const { bus, driver, hub, store } = this.deps;
		const jobId = job._id.toString();
		const serverId = job.serverId.toString();
		const { action } = job;
		const token = generateAgentToken();
		const jobLog = new JobLog(
			{
				persist: async (text, tail) => {
					await ProvisionJob.updateOne(
						// A worker that lost its lock never overwrites the new owner's log.
						this.ownedBy(job),
						{ $set: { log: text, logTail: tail } }
					).exec();
				},
				publish: (append) =>
					bus.publish(serverId, {
						jobId,
						logAppend: append,
						status: "running",
						type: "job",
					}),
			},
			{ initial: job.log, secrets: [...(this.deps.secrets ?? []), token] }
		);
		jobLog.line(
			`[${new Date().toISOString()}] ${action} attempt ${job.attempts}/${job.maxAttempts} on ${this.workerId} (driver: ${driver.name})`
		);

		const server = await GameServer.findById(serverId).exec();
		if (
			!server ||
			((server.status === "deleted" || server.desiredState === "deleted") &&
				action !== "destroy")
		) {
			await this.finish(job, jobLog, "canceled", "Server no longer exists");
			return;
		}

		const network = job.scope === "network";
		const rotate = rotatesToken(job, server, driver);
		const running = await store.update(serverId, {
			$set: runningFields(job, rotate ? hashToken(token) : null),
		});
		bus.publish(serverId, {
			jobId,
			logAppend: "",
			status: "running",
			type: "job",
		});
		await logActivity({
			message: `${action} started (attempt ${job.attempts}/${job.maxAttempts})`,
			metadata: { jobId },
			serverId,
			type: `provision.${action}.started`,
		});

		const shutdown = await this.beforeVmDeletion(job, jobLog, signal);

		const snapshot = (running ?? server).toObject() as DriverServer;
		try {
			if (signal.aborted) {
				throw new Error(`${action} was aborted`);
			}
			const result = await driver.run({
				action,
				agentToken: token,
				log: (line) => jobLog.line(line),
				scope: network ? "network" : null,
				server: snapshot,
				signal,
				updateServer: async (patch) => {
					await GameServer.updateOne({ _id: serverId }, { $set: patch }).exec();
					Object.assign(snapshot, patch);
				},
				waitForAgent: (timeoutMs) =>
					hub.waitForConnection(serverId, timeoutMs, signal),
			});

			if (network) {
				await this.applyNetworkSuccess(job, jobLog, result, rotate);
			} else {
				// v6 M1: a redeploy usually keeps the VM (only the agent
				// restarts) and the game prepareShutdown stopped stays stopped
				// unless it is started again here.
				if (action === "redeploy" && shutdown?.called) {
					await this.restartAfterRedeploy(job, jobLog, shutdown);
				}
				await this.applySuccess(job, jobLog, result);
			}
			if (driver.name === "alchemy") {
				await clearHetznerBackoff().catch(() => undefined);
			}
		} catch (error) {
			if (shutdown?.called) {
				await this.undoShutdown(job, (text) => jobLog.line(text), shutdown);
			}
			await this.applyFailure(job, jobLog, error, signal.aborted);
		}
		// v5 H5: the waker slot reserved by this job is now either stored
		// (`wakerServerId`) or free again.
		await releaseWakerReservation(serverId).catch((error: unknown) =>
			log.warn("could not release waker reservation", {
				error: errorMessage(error),
				serverId,
			})
		);
	}

	/**
	 * Before a job that deletes (or may replace) the VM: v6 M1
	 * `host.prepareShutdown` on agents that support it, else (hibernate,
	 * destroy) the graceful stop of older agents.
	 */
	private async beforeVmDeletion(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		signal: AbortSignal
	): Promise<PrepareShutdownOutcome | null> {
		const { hub } = this.deps;
		const { action } = job;
		const serverId = job.serverId.toString();
		// v6 M1: agents with "prepare-shutdown" stop the game, sync and
		// unmount the Volume themselves before the VM is deleted.
		const shutdownReason = prepareShutdownReason(job);
		const shutdown = shutdownReason
			? await prepareVmShutdown(hub, serverId, shutdownReason, (text) =>
					jobLog.line(text)
				)
			: null;
		if (
			(action === "hibernate" || action === "destroy") &&
			!shutdown?.called &&
			hub.isConnected(serverId)
		) {
			jobLog.line("Stopping the game gracefully…");
			try {
				const stopped = await stopGameGracefully(hub, serverId, signal);
				jobLog.line(
					stopped
						? "Game stopped."
						: "Game did not report stopped in time; continuing."
				);
			} catch (error) {
				jobLog.line(
					`Graceful stop failed (${errorMessage(error)}); continuing.`
				);
			}
		}

		return shutdown;
	}

	/**
	 * v6 M1: a redeploy succeeded. Undo `host.prepareShutdown` (clears the
	 * shutdown mode of an agent that was not restarted) and start the game
	 * it stopped when the server should run. An agent still reconnecting is
	 * handled when it comes back (best effort, this instance only).
	 */
	private async restartAfterRedeploy(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		shutdown: Extract<PrepareShutdownOutcome, { called: true }>
	): Promise<void> {
		const { hub } = this.deps;
		const serverId = job.serverId.toString();
		if (hub.isConnected(serverId)) {
			await this.undoShutdown(job, (text) => jobLog.line(text), shutdown);
			return;
		}
		jobLog.line(
			"The agent is reconnecting; the game is started again once it is back."
		);
		hub
			.waitForConnection(serverId, REDEPLOY_RESTART_WAIT_MS)
			.then(async (connected) => {
				if (connected) {
					await this.undoShutdown(
						job,
						(text) => log.info(text, { serverId }),
						shutdown
					);
				}
			})
			.catch((error: unknown) =>
				log.warn("could not restart the game after a redeploy", {
					error: errorMessage(error),
					serverId,
				})
			);
	}

	/** v6 M1: the job failed (or a redeploy finished) while the VM may still exist. */
	private async undoShutdown(
		job: ProvisionJobDoc,
		line: (text: string) => void,
		shutdown: Extract<PrepareShutdownOutcome, { called: true }>
	): Promise<void> {
		const serverId = job.serverId.toString();
		const current = await GameServer.findById(serverId)
			.select({ desiredState: 1 })
			.lean()
			.exec()
			.catch(() => null);
		await cancelVmShutdown(this.deps.hub, serverId, line, {
			restartGame:
				shutdown.result?.stoppedGame === true &&
				job.action === "redeploy" &&
				current?.desiredState === "running",
		});
	}

	/** v4: a network job succeeded: keep the status, record the outputs. */
	private async applyNetworkSuccess(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		result: DriverResult,
		rotated: boolean
	): Promise<void> {
		const serverId = job.serverId.toString();
		const fresh = await GameServer.findById(serverId).exec();
		const set: Record<string, unknown> = { statusMessage: null };
		for (const key of ["ipv4", "ipv6", "hostname"] as const) {
			if (result[key] !== undefined) {
				set[key] = result[key];
			}
		}
		if (result.wakerServerId !== undefined) {
			set.wakerServerId = result.wakerServerId;
		}
		for (const [key, value] of Object.entries(result.hetzner ?? {})) {
			set[`hetzner.${key}`] = value;
		}
		if (rotated && fresh?.agentTokenHashNext) {
			set.agentTokenHash = fresh.agentTokenHashNext;
			set.agentTokenHashNext = null;
		}
		await this.deps.store.update(serverId, { $set: set });
		jobLog.line(`[${new Date().toISOString()}] network update succeeded`);
		await this.finish(job, jobLog, "succeeded", null);
		await logActivity({
			message: "Network settings applied (DNS, firewall, ports)",
			metadata: { jobId: job._id.toString(), scope: "network" },
			serverId,
			type: "provision.network.succeeded",
		});
	}

	private async applySuccess(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		result: DriverResult
	): Promise<void> {
		const { bus, hub, store } = this.deps;
		const { action } = job;
		const serverId = job.serverId.toString();
		const jobId = job._id.toString();
		const fresh = await GameServer.findById(serverId).exec();
		const set: Record<string, unknown> = {
			...driverResultFields(result),
			...v2SuccessFields(job, result),
		};
		if (startsVm(action) && fresh?.agentTokenHashNext) {
			set.agentTokenHash = fresh.agentTokenHashNext;
			set.agentTokenHashNext = null;
		}
		if (action === "hibernate" || action === "destroy") {
			hub.disconnect(
				serverId,
				action === "destroy" ? "server destroyed" : "server hibernated"
			);
			Object.assign(set, {
				agentConnected: false,
				agentTokenHash:
					action === "destroy" ? null : (fresh?.agentTokenHash ?? null),
				agentTokenHashNext: null,
				powerState: null,
				// v6 L13: a wake that never reached running is not measured later.
				wakeRequest: null,
			});
		}
		if (action === "destroy") {
			Object.assign(set, destroyedFields(new Date()));
			bus.clear(serverId);
		} else if (action === "hibernate") {
			// v7 L14: a hibernated server holds no stats / players / scrollback.
			bus.evict(serverId);
		}
		const vm = vmLifetimeFields(job, fresh);
		Object.assign(set, vm.set);
		const next = statusAfterSuccess(action, {
			agentConnected: hub.isConnected(serverId),
			powerState: fresh?.powerState ?? null,
			suspended: Boolean(fresh?.suspendedAt),
		});
		// Keep a status the hello handler already advanced (e.g. active) for VM-starting actions.
		const keepAdvanced =
			startsVm(action) &&
			fresh &&
			(fresh.status === "active" || fresh.status === "installing");
		const update: UpdateQuery<GameServerFields> = {
			$set: keepAdvanced ? set : { ...set, ...next },
			...releasedLabel(action),
			...(vm.roundUp ? { $push: { "billing.vmRoundUps": vm.roundUp } } : {}),
		};
		await store.update(serverId, update);
		jobLog.line(`[${new Date().toISOString()}] ${action} succeeded`);
		await this.finish(job, jobLog, "succeeded", null);
		await logActivity({
			message: `${action} succeeded`,
			metadata: {
				jobId,
				// Why the job ran (plan change, waker replaced, ...): notifications
				// skip internal re-applies (v3 F1).
				reason:
					typeof job.context?.reason === "string" ? job.context.reason : null,
			},
			serverId,
			type: `provision.${action}.succeeded`,
		});
	}

	private async applyFailure(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		error: unknown,
		aborted: boolean
	): Promise<void> {
		const { bus } = this.deps;
		const { action } = job;
		const serverId = job.serverId.toString();
		const jobId = job._id.toString();
		const message = jobLog.redact(errorMessage(error));
		if (aborted && this.stopped) {
			// Control-plane shutdown / hot reload, not a real failure: requeue the
			// job untouched (attempt not counted) so the next process resumes it.
			jobLog.line(
				`[${new Date().toISOString()}] ${action} interrupted by control-plane shutdown; requeued`
			);
			await jobLog.flush();
			await ProvisionJob.updateOne(this.ownedBy(job), {
				$inc: { attempts: -1 },
				$set: {
					lockedAt: null,
					lockedBy: null,
					runAfter: new Date(),
					status: "queued",
				},
			}).exec();
			return;
		}
		jobLog.line(`[${new Date().toISOString()}] ${action} failed: ${message}`);
		if (await this.handledAsCapacityWait(job, jobLog, message, aborted)) {
			return;
		}
		const hostKeyMismatch = hostKeyMismatchHit(job, jobLog, message);
		const willRetry =
			!(aborted || hostKeyMismatch || accountLimitHit(job, jobLog, message)) &&
			job.attempts < job.maxAttempts;
		if (hostKeyMismatch) {
			await this.deps
				.onHostKeyMismatch?.({
					action,
					jobId,
					message,
					serverId,
				})
				.catch((alertError: unknown) =>
					log.warn("host key mismatch alert failed", {
						error: errorMessage(alertError),
					})
				);
		}
		let delayMs = retryDelayMs(job.attempts);
		if (classifyJobError(message) === "provider_rate_limited") {
			// v4 F4: back off platform-wide, and retry this job after it.
			const until = await recordHetznerRateLimit(message).catch(() => null);
			if (until) {
				jobLog.line(
					`Hetzner rate limit: no provisioning until ${until.toISOString()}`
				);
				delayMs = Math.max(delayMs, until.getTime() - Date.now());
			}
		}
		await this.recordFailureStatus(job, message, willRetry, delayMs);
		if (willRetry) {
			jobLog.line(`Retrying in ${Math.round(delayMs / 1000)}s`);
			await jobLog.flush();
			await ProvisionJob.updateOne(this.ownedBy(job), {
				$set: {
					error: message,
					errorClass: classifyJobError(message),
					lockedAt: null,
					lockedBy: null,
					runAfter: new Date(Date.now() + delayMs),
					status: "queued",
				},
			}).exec();
			bus.publish(serverId, {
				jobId,
				logAppend: "",
				status: "queued",
				type: "job",
			});
		} else {
			await this.finish(job, jobLog, "failed", message);
			await this.abortPlanChange(job, jobLog, message);
			await logActivity({
				message: `${action} failed: ${message.slice(0, 500)}`,
				metadata: { jobId },
				serverId,
				type: `provision.${action}.failed`,
			});
		}
	}

	/** Server status after a failed attempt (a network job keeps the VM state). */
	private async recordFailureStatus(
		job: ProvisionJobDoc,
		message: string,
		willRetry: boolean,
		delayMs: number
	): Promise<void> {
		const { store } = this.deps;
		const { action } = job;
		const serverId = job.serverId.toString();
		if (job.scope === "network") {
			// The VM keeps running (or sleeping): only report the failure.
			await store.update(serverId, {
				$set: {
					statusMessage: willRetry
						? `Network update failed; retrying in ${Math.round(delayMs / 1000)}s`
						: `Network update failed: ${message.slice(0, 300)}`,
					...(willRetry ? {} : { agentTokenHashNext: null }),
				},
			});
		} else {
			const next = statusAfterFailure(action, message, {
				attempt: job.attempts,
				delayMs,
				maxAttempts: job.maxAttempts,
				willRetry,
			});
			await store.update(serverId, {
				$set: {
					...next,
					// A job that failed for good ends any plan change in progress
					// (planId already holds the target; the next VM start applies it).
					// v6 L13: a wake that failed for good is not measured later.
					...(willRetry
						? {}
						: {
								agentTokenHashNext: null,
								pendingPlanId: null,
								...(action === "wake" ? { wakeRequest: null } : {}),
							}),
				},
			});
		}
	}

	/** v5 B3: a wake without stock waits for capacity (see `waitForCapacity`). */
	private async handledAsCapacityWait(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		message: string,
		aborted: boolean
	): Promise<boolean> {
		if (
			aborted ||
			job.action !== "wake" ||
			job.scope === "network" ||
			!isNoStockError(message)
		) {
			return false;
		}
		return await this.waitForCapacity(job, jobLog, message);
	}

	/**
	 * v5 B3: a wake found no stock of its server type. Requeue it after
	 * 5, 15 and 60 minutes (attempts not counted, status stays `waking`,
	 * no running minutes billed: `wakeCapacity` is set), notify the owner
	 * once (`server.wake_failed_capacity`), then switch to a CPX type with
	 * the same RAM in the same location (`serverTypeOverride` →
	 * `GS_SERVER_TYPE`), logged as a loss with an operator alert. Never
	 * moves location (the Volume lives there). False: not handled here.
	 */
	private async waitForCapacity(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		message: string
	): Promise<boolean> {
		const { bus, capacity, store } = this.deps;
		const serverId = job.serverId.toString();
		const server = await GameServer.findById(serverId).exec();
		if (server?.desiredState !== "running") {
			return false;
		}
		const now = new Date();
		const previous = server.wakeCapacity ?? null;
		const attempts = (previous?.attempts ?? 0) + 1;
		let fallbackType: string | null = null;
		if (attempts > CAPACITY_WAKE_DELAYS_MS.length && capacity) {
			fallbackType = await capacity
				.fallbackServerType(server.toObject() as DriverServer)
				.catch(() => null);
		}
		const delayMs = fallbackType ? 0 : capacityRetryDelayMs(attempts);
		const minutes = Math.round(delayMs / MINUTE_MS);
		const statusMessage = fallbackType
			? `No ${server.planId} capacity in ${server.location}; waking on a ${fallbackType} with the same memory`
			: `Waiting for data center capacity in ${server.location}; retrying in ${minutes} min (not billed while waiting)`;
		const notify = !previous?.notifiedAt;
		await store.update(serverId, {
			$set: {
				agentTokenHashNext: null,
				serverTypeOverride: fallbackType ?? server.serverTypeOverride ?? null,
				status: "waking",
				statusMessage,
				wakeCapacity: {
					attempts,
					notifiedAt: notify ? now : (previous?.notifiedAt ?? null),
					since: previous?.since ?? now,
				},
			},
		});
		jobLog.line(statusMessage);
		await jobLog.flush();
		await ProvisionJob.updateOne(this.ownedBy(job), {
			// Capacity waits are not failed attempts.
			$inc: { attempts: -1 },
			$set: {
				error: message,
				errorClass: "provider_capacity",
				lockedAt: null,
				lockedBy: null,
				runAfter: new Date(now.getTime() + delayMs),
				status: "queued",
			},
		}).exec();
		bus.publish(serverId, {
			jobId: job._id.toString(),
			logAppend: "",
			status: "queued",
			type: "job",
		});
		if (notify) {
			await logActivity({
				message: `The data center in ${server.location} has no capacity for this server right now; the wake is retried automatically (5, 15, 60 min) and not billed while waiting`,
				metadata: { attempts, jobId: job._id.toString() },
				serverId,
				type: "server.wake_failed_capacity",
			});
		}
		if (fallbackType && capacity) {
			await capacity
				.onFallback({
					fallbackType,
					location: server.location,
					planId: server.planId,
					serverId,
				})
				.catch(() => undefined);
		}
		return true;
	}

	/**
	 * A plan-change hibernate that failed for good must not be followed by its
	 * queued final wake: the old VM may still run with the Volume attached,
	 * and waking on the new server type would replace it in place.
	 */
	private async abortPlanChange(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		message: string
	): Promise<void> {
		const context = job.context as {
			final?: unknown;
			reason?: unknown;
		} | null;
		if (context?.reason !== PLAN_CHANGE_REASON || context.final === true) {
			return;
		}
		const canceled = await ProvisionJob.updateMany(
			{
				"context.reason": PLAN_CHANGE_REASON,
				serverId: job.serverId,
				status: "queued",
			},
			{
				$set: {
					error: `Plan change aborted: ${job.action} failed`,
					finishedAt: new Date(),
					status: "canceled",
				},
			}
		).exec();
		if (canceled.modifiedCount === 0) {
			return;
		}
		jobLog.line(`Canceled ${canceled.modifiedCount} queued plan-change job(s)`);
		await jobLog.flush();
		await this.deps.store.update(job.serverId.toString(), {
			$set: {
				statusMessage: `Plan change failed: ${message.slice(0, 200)}. Hibernate the server, then wake it, to apply the new plan.`,
			},
		});
	}

	private async finish(
		job: ProvisionJobDoc,
		jobLog: JobLog,
		status: "succeeded" | "failed" | "canceled",
		error: string | null
	): Promise<void> {
		await jobLog.flush();
		const finishedAt = new Date();
		const { text } = jobLog;
		const redactedError = error === null ? null : jobLog.redact(error);
		const updated = await ProvisionJob.findOneAndUpdate(
			this.ownedBy(job),
			{
				$set: {
					error: redactedError,
					errorClass:
						status === "succeeded" || redactedError === null
							? null
							: classifyJobError(redactedError),
					failedExpiresAt:
						status === "failed"
							? new Date(finishedAt.getTime() + FAILED_JOB_RETENTION_MS)
							: null,
					finishedAt,
					lockedAt: null,
					lockedBy: null,
					log: text,
					logTail: jobLogTail(text),
					status,
				},
			},
			{ returnDocument: "after" }
		)
			.select({ log: 0 })
			.exec();
		countFinishedJob(job.action, status);
		if (!updated) {
			log.warn("provision job finished after losing its lock; not recorded", {
				jobId: job._id.toString(),
				status,
			});
			return;
		}
		this.deps.bus.publish(job.serverId.toString(), {
			jobId: job._id.toString(),
			logAppend: "",
			status,
			type: "job",
		});
		log.info("provision job finished", {
			...toJobSummaryDto(updated),
			error: updated.error,
		});
	}

	/** Re-attach driver-managed processes (local driver) after an API restart. */
	private async recoverDriver(): Promise<void> {
		const { driver, queue } = this.deps;
		if (!driver.recover) {
			return;
		}
		const servers = await GameServer.find({
			desiredState: "running",
			status: {
				$in: ["active", "installing", "unreachable", "provisioning", "waking"],
			},
		}).exec();
		const eligible: DriverServer[] = [];
		for (const server of servers) {
			if (!(await queue.hasPendingJob(server._id.toString()))) {
				eligible.push(server.toObject() as DriverServer);
			}
		}
		await driver.recover(eligible, async (server) => {
			const token = generateAgentToken();
			await GameServer.updateOne(
				{ _id: server._id },
				{ $set: { agentTokenHash: hashToken(token), agentTokenHashNext: null } }
			).exec();
			return token;
		});
	}
}
