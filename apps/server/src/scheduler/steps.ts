import { toObjectId } from "@alchemy/db/ids";
import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import type { ProvisionAction } from "@alchemy/shared/api";
import type { Backup, PowerState } from "@alchemy/shared/protocol";
import {
	MAX_BACKUP_KEEP_LAST,
	renderBackupName,
	SCHEDULE_LOG_MAX_CHARS,
	type ScheduleRunStatus,
	type ScheduleStep,
} from "@alchemy/shared/schedules";

import type { BillingService } from "../billing/service";
import { toApiHttpError } from "../lib/errors";
import type { JobQueue } from "../provisioner/queue";
import type { ServerBus } from "../realtime/bus";
import type { OffsiteBackupService } from "../services/offsite-backups";
import { performPower, queueHibernate, queueWake } from "../services/power";
import type { ServerStore } from "../services/server-store";
import type { TunnelHub } from "../tunnel/hub";
import { RpcError, rpcTimeoutFor } from "../tunnel/rpc";

export interface StepDeps {
	/** Wake gate (`canRun`) shared with every other way of waking. */
	billing: Pick<BillingService, "canRun">;
	bus: ServerBus;
	hub: Pick<
		TunnelHub,
		"call" | "hasFeature" | "isConnected" | "waitForConnection"
	>;
	/** v4 F2: offsite copies of backup steps with `offsite: true`. */
	offsite?: Pick<OffsiteBackupService, "enabled" | "rotateSchedule" | "upload">;
	queue: JobQueue;
	store: ServerStore;
}

export interface StepTimings {
	/** Wait for the agent after a wake / start (default 10 min). */
	agentWaitMs: number;
	/** Wait for a backup to finish (default 30 min). */
	backupWaitMs: number;
	/** Poll interval of provision jobs (default 5 s). */
	jobPollMs: number;
	/** Wait for a provision job (default 20 min). */
	jobWaitMs: number;
}

export const DEFAULT_STEP_TIMINGS: StepTimings = {
	agentWaitMs: 10 * 60_000,
	backupWaitMs: 30 * 60_000,
	jobPollMs: 5000,
	jobWaitMs: 20 * 60_000,
};

export interface RunnableSchedule {
	/** Schedule id: tags backups for `keepLast` rotation (v3 H9). */
	id?: string;
	name: string;
	onlyWhenEmpty: boolean;
	serverId: string;
	steps: ScheduleStep[];
	timezone: string;
}

export interface StepContext {
	deps: StepDeps;
	/** Append a log line (the scheduler persists + publishes it). */
	log: (line: string) => void;
	signal: AbortSignal;
	timings: StepTimings;
}

export interface RunOutcome {
	status: Exclude<ScheduleRunStatus, "running">;
}

class StepFailure extends Error {}

/** Game process states in which nobody can be connected. */
/**
 * Backups an agent holds before it refuses `backup.create` (MAX_BACKUPS in
 * apps/agent/src/backups.ts; equal to MAX_BACKUP_KEEP_LAST).
 */
const AGENT_MAX_BACKUPS = MAX_BACKUP_KEEP_LAST;

const GAME_DOWN_STATES: ReadonlySet<PowerState> = new Set([
	"crashed",
	"installing",
	"stopped",
]);

/** Append a line to a run log, keeping the most recent SCHEDULE_LOG_MAX_CHARS. */
export function appendLog(log: string, line: string): string {
	const next = log ? `${log}\n${line}` : line;
	if (next.length <= SCHEDULE_LOG_MAX_CHARS) {
		return next;
	}
	const tail = next.slice(next.length - SCHEDULE_LOG_MAX_CHARS + 40);
	const newline = tail.indexOf("\n");
	return `[… earlier lines truncated …]\n${newline >= 0 ? tail.slice(newline + 1) : tail}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new StepFailure("Interrupted"));
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new StepFailure("Interrupted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function describeError(error: unknown): string {
	if (error instanceof RpcError && error.code === "agent_offline") {
		return "Server is not running";
	}
	if (error instanceof Error && error.message) {
		return error.message;
	}
	return toApiHttpError(error).message;
}

async function loadServer(
	deps: StepDeps,
	serverId: string
): Promise<GameServerDoc> {
	const server = await deps.store.findById(serverId);
	if (
		!server ||
		server.status === "deleted" ||
		server.desiredState === "deleted"
	) {
		throw new StepFailure("Server no longer exists");
	}
	return server;
}

/**
 * Players online right now (hibernated / offline servers and a stopped game
 * count as empty). Throws when the count is unknown while the game is up.
 */
export async function onlinePlayers(
	deps: StepDeps,
	server: GameServerDoc
): Promise<number> {
	const serverId = server._id.toString();
	if (
		server.status === "hibernated" ||
		server.status === "suspended" ||
		!deps.hub.isConnected(serverId)
	) {
		return 0;
	}
	if (deps.hub.hasFeature(serverId, "players")) {
		const snapshot = await deps.hub.call(serverId, "players.list", {});
		if (snapshot.supported) {
			return snapshot.online;
		}
	}
	// Unsupported snapshot (query failed) or an old agent: never read an
	// unknown count as 0 while the game may have players connected.
	const status = await deps.hub.call(serverId, "status.get", {});
	if (GAME_DOWN_STATES.has(status.state)) {
		return 0;
	}
	const online = status.stats?.players?.online;
	if (online === undefined) {
		throw new StepFailure("Could not determine online players");
	}
	return online;
}

/** Poll until no job of `actions` is pending; fail when the newest one failed. */
async function waitForJobs(
	ctx: StepContext,
	serverId: string,
	actions: ProvisionAction[]
): Promise<void> {
	const deadline = Date.now() + ctx.timings.jobWaitMs;
	while (await ctx.deps.queue.hasPendingJob(serverId, actions)) {
		if (Date.now() > deadline) {
			throw new StepFailure(
				`Timed out after ${Math.round(ctx.timings.jobWaitMs / 60_000)} min waiting for ${actions.join("/")}`
			);
		}
		await sleep(ctx.timings.jobPollMs, ctx.signal);
	}
	const last = await ProvisionJob.findOne({
		action: { $in: actions },
		serverId: toObjectId(serverId),
	})
		.sort({ createdAt: -1 })
		.select({ action: 1, error: 1, status: 1 })
		.lean()
		.exec();
	if (last?.status === "failed") {
		throw new StepFailure(
			`${last.action} failed: ${(last.error ?? "unknown error").slice(0, 300)}`
		);
	}
}

async function waitForAgent(ctx: StepContext, serverId: string): Promise<void> {
	const connected = await ctx.deps.hub.waitForConnection(
		serverId,
		ctx.timings.agentWaitMs,
		ctx.signal
	);
	if (!connected) {
		throw new StepFailure(
			ctx.signal.aborted
				? "Interrupted"
				: "The server did not come online in time"
		);
	}
}

/** Wait for a backup to reach ready/failed via `backup` events (+ list polling fallback). */
async function waitForBackup(
	ctx: StepContext,
	serverId: string,
	start: () => Promise<Backup>
): Promise<Backup> {
	const seen = new Map<string, Backup>();
	let resolveEvent: (() => void) | null = null;
	const unsubscribe = ctx.deps.bus.subscribe(serverId, (message) => {
		if (message.type === "backup") {
			seen.set(message.backup.id, message.backup);
			resolveEvent?.();
		}
	});
	try {
		const created = await start();
		const deadline = Date.now() + ctx.timings.backupWaitMs;
		let current = seen.get(created.id) ?? created;
		while (current.status === "creating") {
			if (Date.now() > deadline) {
				throw new StepFailure("Timed out waiting for the backup");
			}
			await Promise.race([
				new Promise<void>((resolve) => {
					resolveEvent = resolve;
				}),
				sleep(Math.min(30_000, ctx.timings.backupWaitMs), ctx.signal),
			]);
			resolveEvent = null;
			const fromEvent = seen.get(created.id);
			if (fromEvent) {
				current = fromEvent;
				continue;
			}
			if (ctx.deps.hub.isConnected(serverId)) {
				const { backups } = await ctx.deps.hub.call(
					serverId,
					"backup.list",
					{}
				);
				current = backups.find((b) => b.id === created.id) ?? current;
			}
		}
		return current;
	} finally {
		unsubscribe();
	}
}

/**
 * `keepLast` rotation (v3 H9): delete the oldest ready backups created by
 * this schedule beyond `keepLast`. Backups made by hand or by other
 * schedules are never touched. Returns how many were deleted.
 */
export async function rotateBackups(
	deps: Pick<StepDeps, "hub">,
	serverId: string,
	scheduleId: string,
	keepLast: number,
	options: { onlyWhenFull?: boolean } = {}
): Promise<number> {
	const { backups } = await deps.hub.call(serverId, "backup.list", {});
	if (options.onlyWhenFull && backups.length < AGENT_MAX_BACKUPS) {
		return 0;
	}
	const own = backups
		.filter(
			(backup) => backup.scheduleId === scheduleId && backup.status === "ready"
		)
		.sort((a, b) => b.createdAt - a.createdAt);
	let removed = 0;
	for (const backup of own.slice(keepLast)) {
		await deps.hub.call(serverId, "backup.delete", { id: backup.id });
		removed += 1;
	}
	return removed;
}

/** A `backup` step: create, wait, then rotate with `keepLast` (v3 H9). */
async function runBackupStep(
	ctx: StepContext,
	schedule: RunnableSchedule,
	step: Extract<ScheduleStep, { type: "backup" }>
): Promise<string> {
	const { deps } = ctx;
	const { serverId } = schedule;
	if (!deps.hub.isConnected(serverId)) {
		throw new StepFailure("Server is not running");
	}
	const server = await loadServer(deps, serverId);
	const name = renderBackupName(step.nameTemplate, {
		date: new Date(),
		scheduleName: schedule.name,
		serverName: server.name,
		timezone: schedule.timezone,
	});
	// v3 H9: agents with "disk-events" tag backups with the schedule.
	const tagged =
		schedule.id !== undefined && deps.hub.hasFeature(serverId, "disk-events");
	const rotateId =
		step.keepLast !== undefined && tagged ? schedule.id : undefined;
	let removed = 0;
	if (rotateId !== undefined && step.keepLast !== undefined) {
		// Make room first: the agent refuses a create once it holds
		// AGENT_MAX_BACKUPS, which would otherwise wedge the schedule for good.
		removed += await rotateBackups(
			deps,
			serverId,
			rotateId,
			step.keepLast - 1,
			{ onlyWhenFull: true }
		);
	}
	const backup = await waitForBackup(ctx, serverId, () =>
		deps.hub.call(
			serverId,
			"backup.create",
			tagged ? { name, scheduleId: schedule.id } : { name },
			{ timeoutMs: rpcTimeoutFor("backup.create") }
		)
	);
	if (backup.status !== "ready") {
		throw new StepFailure(
			`Backup "${name}" failed${backup.error ? `: ${backup.error}` : ""}`
		);
	}
	let summary = `${name} (${Math.round(backup.sizeBytes / 1024 / 1024)} MiB)`;
	if (step.offsite) {
		summary += await copyOffsite(deps, schedule, backup.id, step.keepLast);
	}
	if (rotateId === undefined || step.keepLast === undefined) {
		return summary;
	}
	removed += await rotateBackups(deps, serverId, rotateId, step.keepLast);
	return removed > 0
		? `${summary}; removed ${removed} older backup${removed === 1 ? "" : "s"} of this schedule`
		: summary;
}

/** v4 F2: copy a scheduled backup offsite (rotating the schedule's copies). */
async function copyOffsite(
	deps: StepDeps,
	schedule: RunnableSchedule,
	backupId: string,
	keepLast: number | undefined
): Promise<string> {
	if (!deps.offsite?.enabled) {
		throw new StepFailure(
			"Offsite backups are not configured on this platform"
		);
	}
	try {
		await deps.offsite.upload(schedule.serverId, backupId, {
			reason: "schedule",
			...(schedule.id ? { scheduleId: schedule.id } : {}),
		});
	} catch (error) {
		throw new StepFailure(
			`Offsite copy failed: ${toApiHttpError(error).message}`
		);
	}
	if (schedule.id && keepLast !== undefined) {
		const removed = await deps.offsite.rotateSchedule(
			schedule.serverId,
			schedule.id,
			keepLast
		);
		return removed > 0
			? `; copied offsite (removed ${removed} older offsite cop${removed === 1 ? "y" : "ies"})`
			: "; copied offsite";
	}
	return "; copied offsite";
}

async function runStep(
	ctx: StepContext,
	schedule: RunnableSchedule,
	step: ScheduleStep
): Promise<string> {
	const { deps } = ctx;
	const { serverId } = schedule;
	switch (step.type) {
		case "power": {
			const server = await loadServer(deps, serverId);
			const result = await performPower(deps, server, step.action, null);
			if (result.queued === "wake") {
				await waitForJobs(ctx, serverId, ["wake"]);
				await waitForAgent(ctx, serverId);
				return "woke the server from hibernation";
			}
			return `${step.action} sent`;
		}
		case "command": {
			if (!deps.hub.isConnected(serverId)) {
				throw new StepFailure("Server is not running");
			}
			await deps.hub.call(serverId, "console.command", {
				command: step.command,
			});
			return step.command;
		}
		case "backup":
			return await runBackupStep(ctx, schedule, step);
		case "hibernate": {
			const server = await loadServer(deps, serverId);
			const { queued } = await queueHibernate(deps, server, null, {
				message: `Hibernation requested by schedule "${schedule.name}"`,
			});
			await waitForJobs(ctx, serverId, ["hibernate"]);
			return queued ? "hibernated" : "already hibernated";
		}
		case "wake": {
			const server = await loadServer(deps, serverId);
			if (["active", "installing"].includes(server.status)) {
				return "already running";
			}
			if (server.status !== "waking") {
				await queueWake(deps, server, null, {
					message: `Wake requested by schedule "${schedule.name}"`,
					source: "schedule",
				});
			}
			await waitForJobs(ctx, serverId, ["wake"]);
			await waitForAgent(ctx, serverId);
			return "server is online";
		}
		case "wait":
			await sleep(step.seconds * 1000, ctx.signal);
			return `${step.seconds}s`;
		default:
			throw new StepFailure(`Unknown step ${(step as { type: string }).type}`);
	}
}

/**
 * Execute a schedule's steps in order. The first failing step fails the run;
 * `onlyWhenEmpty` skips the run when players are online. Never throws.
 */
export async function runSteps(
	ctx: StepContext,
	schedule: RunnableSchedule
): Promise<RunOutcome> {
	const total = schedule.steps.length;
	try {
		if (schedule.onlyWhenEmpty) {
			const server = await loadServer(ctx.deps, schedule.serverId);
			const online = await onlinePlayers(ctx.deps, server);
			if (online > 0) {
				ctx.log(`Skipped: ${online} player${online === 1 ? "" : "s"} online`);
				return { status: "skipped" };
			}
		}
	} catch (error) {
		ctx.log(`Could not check online players: ${describeError(error)}`);
		return { status: "failed" };
	}
	for (const [index, step] of schedule.steps.entries()) {
		const prefix = `[${index + 1}/${total}] ${step.type}`;
		if (ctx.signal.aborted) {
			ctx.log(`${prefix}: not run (interrupted)`);
			return { status: "failed" };
		}
		try {
			const message = await runStep(ctx, schedule, step);
			ctx.log(`${prefix}: ${message}`);
		} catch (error) {
			ctx.log(`${prefix}: failed: ${describeError(error)}`);
			const skipped = total - index - 1;
			if (skipped > 0) {
				ctx.log(`${skipped} remaining step${skipped === 1 ? "" : "s"} skipped`);
			}
			return { status: "failed" };
		}
	}
	return { status: "succeeded" };
}
