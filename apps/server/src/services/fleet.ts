import { randomInt } from "node:crypto";

import {
	FleetRollout,
	type FleetRolloutLean,
	type RolloutBatchFields,
} from "@alchemy/db/models/fleet-rollout.model";
import {
	GameServer,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import type { ServerStatus } from "@alchemy/shared/api";
import {
	FLEET_RECONNECT_TIMEOUT_MS,
	type FleetAgentDto,
	type FleetRedeployInput,
	FleetRedeployInputSchema,
	type FleetResponse,
	type FleetRolloutDto,
	JOB_PRIORITY,
	planRolloutBatches,
} from "@alchemy/shared/fleet";
import type { QueryFilter, Types } from "mongoose";

import type { AppConfig } from "../config";
import { conflict, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { hetznerBackoffUntil } from "../provisioner/capacity";
import type { JobQueue } from "../provisioner/queue";
import { logActivity } from "./activity";
import { findUsers } from "./users";

const log = createLogger("fleet");

const ROLLOUT_TICK_MS = 30_000;
const OBJECT_ID = /^[a-f\d]{24}$/i;
const ROLLOUT_LEASE_MS = 2 * 60_000;
const ROLLOUTS_LISTED = 20;
const FLEET_LIST_LIMIT = 5000;
/** Only running servers are redeployed (hibernated ones get the new agent on wake). */
const REDEPLOYABLE: ServerStatus[] = ["active", "installing"];

type ServerLean = GameServerFields & { _id: Types.ObjectId };

const iso = (date: Date | null | undefined): string | null =>
	date ? new Date(date).toISOString() : null;

/** Fisher-Yates with a CSPRNG (rollout order must not be predictable by tenants). */
export function shuffle<T>(items: readonly T[]): T[] {
	const out = [...items];
	for (let index = out.length - 1; index > 0; index -= 1) {
		const other = randomInt(index + 1);
		[out[index], out[other]] = [out[other] as T, out[index] as T];
	}
	return out;
}

export function isOutdated(
	server: Pick<ServerLean, "agent">,
	current: string | null
): boolean {
	return current !== null && (server.agent?.buildId ?? null) !== current;
}

export function toRolloutDto(rollout: FleetRolloutLean): FleetRolloutDto {
	return {
		batches: rollout.batches.map((batch) => ({
			failed: batch.failed,
			index: batch.index,
			runAfter: iso(batch.runAfter),
			servers: batch.serverIds.length,
			status: batch.status,
			succeeded: batch.succeeded,
		})),
		createdAt: iso(rollout.createdAt) ?? new Date(0).toISOString(),
		createdBy: rollout.createdBy,
		haltedReason: rollout.haltedReason ?? null,
		id: rollout._id.toString(),
		input: FleetRedeployInputSchema.parse(rollout.input),
		status: rollout.status,
		targetBuildId: rollout.targetBuildId,
		total: rollout.batches.reduce(
			(sum, batch) => sum + batch.serverIds.length,
			0
		),
		updatedAt: iso(rollout.updatedAt) ?? new Date(0).toISOString(),
	};
}

/**
 * Fleet visibility and staged redeploys (v4 F4, operators only): agent
 * builds and egress health per server, and rollouts that redeploy running
 * servers in canary + batches, halting on too many failures.
 */
export class FleetService {
	private readonly config: Pick<
		AppConfig,
		"agentBuildId" | "provisionerGlobalConcurrency"
	>;
	private readonly queue: JobQueue;
	private timer: ReturnType<typeof setInterval> | null = null;
	private ticking = false;
	readonly instanceId =
		`fleet:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
	lastTickAt: Date | null = null;

	constructor(options: {
		config: Pick<AppConfig, "agentBuildId" | "provisionerGlobalConcurrency">;
		queue: JobQueue;
	}) {
		this.config = options.config;
		this.queue = options.queue;
	}

	get currentBuildId(): string | null {
		return this.config.agentBuildId;
	}

	async overview(
		filters: { egress?: string; outdated?: boolean; q?: string } = {}
	): Promise<FleetResponse> {
		const current = this.currentBuildId;
		const servers = await GameServer.find({ status: { $ne: "deleted" } })
			.sort({ createdAt: -1 })
			.limit(FLEET_LIST_LIMIT)
			.lean<ServerLean[]>()
			.exec();
		const owners = await findUsers(servers.map((server) => server.userId));
		const all: FleetAgentDto[] = servers.map((server) => ({
			agent: server.agent
				? {
						buildId: server.agent.buildId ?? null,
						connectedAt:
							iso(server.agent.connectedAt) ?? new Date(0).toISOString(),
						egress: server.agent.egress ?? null,
						egressCheckedAt: iso(server.agent.egressCheckedAt),
						features: [...(server.agent.features ?? [])],
						hostname: server.agent.hostname ?? "",
						protocolVersion: server.agent.protocolVersion ?? 0,
						snat: server.agent.snat ?? null,
						version: server.agent.version ?? "",
					}
				: null,
			agentConnected: Boolean(server.agentConnected),
			gameId: server.gameId,
			// v7 L5: the pinned SSH host key (null when unpinned).
			hostKeyFingerprint: server.hetzner?.hostKeyFingerprint ?? null,
			lastSeenAt: iso(server.lastSeenAt),
			location: server.location,
			name: server.name,
			outdated: isOutdated(server, current),
			ownerEmail: owners.get(server.userId)?.email || null,
			planId: server.planId,
			serverId: server._id.toString(),
			slug: server.slug,
			status: server.status,
		}));
		const byBuildId: Record<string, number> = {};
		for (const agent of all) {
			if (agent.agent) {
				const key = agent.agent.buildId ?? "unknown";
				byBuildId[key] = (byBuildId[key] ?? 0) + 1;
			}
		}
		const q = filters.q?.trim().toLowerCase();
		const agents = all.filter(
			(agent) =>
				(filters.outdated === undefined ||
					agent.outdated === filters.outdated) &&
				(!filters.egress || agent.agent?.egress === filters.egress) &&
				(!q ||
					agent.name.toLowerCase().includes(q) ||
					agent.slug.includes(q) ||
					agent.serverId === q ||
					(agent.ownerEmail ?? "").toLowerCase().includes(q))
		);
		const [running, backoff, rollouts] = await Promise.all([
			ProvisionJob.countDocuments({ status: "running" }).exec(),
			hetznerBackoffUntil(),
			FleetRollout.find()
				.sort({ createdAt: -1 })
				.limit(ROLLOUTS_LISTED)
				.lean<FleetRolloutLean[]>()
				.exec(),
		]);
		return {
			agents,
			currentBuildId: current ?? "unknown",
			provisioner: {
				concurrency: this.config.provisionerGlobalConcurrency,
				hetznerBackoffUntil: iso(backoff),
				running,
			},
			rollouts: rollouts.map(toRolloutDto),
			summary: {
				byBuildId,
				connected: all.filter((agent) => agent.agentConnected).length,
				egressMissing: all.filter((agent) => agent.agent?.egress === "missing")
					.length,
				outdated: all.filter((agent) => agent.agentConnected && agent.outdated)
					.length,
				total: all.length,
			},
		};
	}

	/** Running servers a rollout would redeploy. */
	private async select(
		input: ReturnType<typeof FleetRedeployInputSchema.parse>
	) {
		const { selector } = input;
		const filter: Record<string, unknown> = {
			desiredState: "running",
			status: { $in: REDEPLOYABLE },
		};
		if (selector.gameIds?.length) {
			filter.gameId = { $in: selector.gameIds };
		}
		if (selector.locations?.length) {
			filter.location = { $in: selector.locations };
		}
		if (selector.serverIds?.length) {
			filter._id = {
				$in: selector.serverIds.filter((id) => OBJECT_ID.test(id)),
			};
		}
		const servers = await GameServer.find(
			filter as QueryFilter<GameServerFields>
		)
			.select({ _id: 1, agent: 1 })
			.lean<Pick<ServerLean, "_id" | "agent">[]>()
			.exec();
		return servers
			.filter(
				(server) =>
					!selector.outdatedOnly || isOutdated(server, this.currentBuildId)
			)
			.map((server) => server._id.toString());
	}

	async redeploy(
		raw: FleetRedeployInput,
		createdBy: string
	): Promise<FleetRolloutDto> {
		const input = FleetRedeployInputSchema.parse(raw);
		const target = this.currentBuildId;
		if (!target) {
			throw conflict(
				"The current agent build is unknown (set AGENT_BUILD_ID)",
				"build_unknown"
			);
		}
		const batches = planRolloutBatches(shuffle(await this.select(input)), {
			batchSize: input.batchSize,
			canaryPercent: input.canaryPercent,
		});
		const now = new Date();
		const batchDocs: RolloutBatchFields[] = batches.map((serverIds, index) => ({
			failed: 0,
			index,
			runAfter: index === 0 ? now : null,
			serverIds,
			startedAt: null,
			status: "pending",
			succeeded: 0,
		}));
		if (input.dryRun) {
			return toRolloutDto({
				_id: { toString: () => "dry-run" } as Types.ObjectId,
				batches: batchDocs,
				createdAt: now,
				createdBy,
				haltedReason: null,
				input,
				lockedUntil: null,
				status: batchDocs.length > 0 ? "running" : "completed",
				targetBuildId: target,
				updatedAt: now,
			});
		}
		const rollout = await FleetRollout.create({
			batches: batchDocs,
			createdBy,
			input,
			status: batchDocs.length > 0 ? "running" : "completed",
			targetBuildId: target,
		});
		log.info("fleet rollout created", {
			batches: batchDocs.length,
			rolloutId: rollout._id.toString(),
			servers: batchDocs.reduce(
				(sum, batch) => sum + batch.serverIds.length,
				0
			),
		});
		await this.advance(rollout._id, now);
		return this.get(rollout._id.toString());
	}

	async get(rolloutId: string): Promise<FleetRolloutDto> {
		const rollout = await this.load(rolloutId);
		return toRolloutDto(rollout);
	}

	private async load(rolloutId: string): Promise<FleetRolloutLean> {
		const rollout = OBJECT_ID.test(rolloutId)
			? await FleetRollout.findById(rolloutId).lean<FleetRolloutLean>().exec()
			: null;
		if (!rollout) {
			throw notFound("Rollout not found");
		}
		return rollout;
	}

	async halt(rolloutId: string): Promise<FleetRolloutDto> {
		const rollout = await this.load(rolloutId);
		if (rollout.status !== "running") {
			throw conflict(`The rollout is ${rollout.status}`, "invalid_state");
		}
		await this.cancelQueuedJobs(rollout._id, "Rollout halted");
		await FleetRollout.updateOne(
			{ _id: rollout._id, status: "running" },
			{ $set: { haltedReason: "manual", status: "halted" } }
		).exec();
		return this.get(rolloutId);
	}

	async resume(rolloutId: string): Promise<FleetRolloutDto> {
		const rollout = await this.load(rolloutId);
		if (rollout.status !== "halted") {
			throw conflict(`The rollout is ${rollout.status}`, "invalid_state");
		}
		const batches = rollout.batches.map((batch) =>
			batch.status === "running" || batch.status === "failed"
				? { ...batch, startedAt: null, status: "pending" as const }
				: batch
		);
		await FleetRollout.updateOne(
			{ _id: rollout._id, status: "halted" },
			{ $set: { batches, haltedReason: null, status: "running" } }
		).exec();
		await this.advance(rollout._id, new Date());
		return this.get(rolloutId);
	}

	async cancel(rolloutId: string): Promise<FleetRolloutDto> {
		const rollout = await this.load(rolloutId);
		if (rollout.status === "completed" || rollout.status === "canceled") {
			throw conflict(`The rollout is ${rollout.status}`, "invalid_state");
		}
		await this.cancelQueuedJobs(rollout._id, "Rollout canceled");
		const batches = rollout.batches.map((batch) =>
			batch.status === "pending" || batch.status === "running"
				? { ...batch, status: "canceled" as const }
				: batch
		);
		await FleetRollout.updateOne(
			{ _id: rollout._id },
			{ $set: { batches, status: "canceled" } }
		).exec();
		return this.get(rolloutId);
	}

	private async cancelQueuedJobs(rolloutId: Types.ObjectId, reason: string) {
		await ProvisionJob.updateMany(
			{ rolloutId, status: "queued" },
			{ $set: { error: reason, finishedAt: new Date(), status: "canceled" } }
		).exec();
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.warn("fleet tick failed", { error: errorMessage(error) })
			);
		}, ROLLOUT_TICK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Advance every running rollout. */
	async tick(now = new Date()): Promise<void> {
		if (this.ticking) {
			return;
		}
		this.ticking = true;
		try {
			const running = await FleetRollout.find({ status: "running" })
				.select({ _id: 1 })
				.lean()
				.exec();
			for (const rollout of running) {
				await this.advance(rollout._id, now);
			}
			this.lastTickAt = new Date();
		} finally {
			this.ticking = false;
		}
	}

	/**
	 * One step of a rollout, under its lease: settle the running batch
	 * (jobs finished and agents back on the target build), halt over the
	 * failure threshold, else start the next batch after the interval.
	 */
	async advance(rolloutId: Types.ObjectId, now = new Date()): Promise<void> {
		// The lease's expiry doubles as its token: only the holder writes the
		// step's result or releases the lease.
		const leaseUntil = new Date(now.getTime() + ROLLOUT_LEASE_MS);
		const leased = await FleetRollout.findOneAndUpdate(
			{
				_id: rolloutId,
				$or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
				status: "running",
			},
			{ $set: { lockedUntil: leaseUntil } },
			{ returnDocument: "after" }
		)
			.lean<FleetRolloutLean>()
			.exec();
		if (!leased) {
			return;
		}
		try {
			await this.step(leased, now, leaseUntil);
		} finally {
			await FleetRollout.updateOne(
				{ _id: rolloutId, lockedUntil: leaseUntil },
				{ $set: { lockedUntil: null } }
			).exec();
		}
	}

	/** Whether the rollout is still running (not halted / canceled meanwhile). */
	private async stillRunning(rolloutId: Types.ObjectId): Promise<boolean> {
		return (
			(await FleetRollout.exists({
				_id: rolloutId,
				status: "running",
			}).exec()) !== null
		);
	}

	private async step(
		rollout: FleetRolloutLean,
		now: Date,
		leaseUntil: Date
	): Promise<void> {
		const input = FleetRedeployInputSchema.parse(rollout.input);
		const batches = rollout.batches.map((batch) => ({ ...batch }));
		const interval = input.batchIntervalSeconds * 1000;
		const state: Pick<FleetRolloutLean, "haltedReason" | "status"> = {
			haltedReason: rollout.haltedReason,
			status: rollout.status,
		};
		const active = batches.find((batch) => batch.status === "running");
		if (active) {
			await this.settleBatch(rollout, active, batches, input, state, now);
		}
		if (
			state.status === "running" &&
			!batches.some((b) => b.status === "running")
		) {
			const next = batches.find((batch) => batch.status === "pending");
			if (!next) {
				state.status = "completed";
			} else if (!next.runAfter) {
				next.runAfter = new Date(now.getTime() + interval);
			} else if (next.runAfter <= now) {
				await this.startBatch(rollout, next, now);
			}
		}
		// Only while still running under this lease: a halt / cancel during
		// the step (or a lease taken over after it expired) wins.
		const written = await FleetRollout.updateOne(
			{ _id: rollout._id, lockedUntil: leaseUntil, status: "running" },
			{ $set: { batches, ...state } }
		).exec();
		if (written.matchedCount === 0 && !(await this.stillRunning(rollout._id))) {
			// Jobs this step enqueued after the operator's cancel must not run.
			await this.cancelQueuedJobs(rollout._id, "Rollout halted");
		}
	}

	/** Count the running batch; finished: halt over the threshold or schedule the next. */
	private async settleBatch(
		rollout: FleetRolloutLean,
		active: RolloutBatchFields,
		batches: RolloutBatchFields[],
		input: ReturnType<typeof FleetRedeployInputSchema.parse>,
		state: Pick<FleetRolloutLean, "haltedReason" | "status">,
		now: Date
	): Promise<void> {
		const outcome = await this.settle(rollout, active, now);
		active.succeeded = outcome.succeeded;
		active.failed = outcome.failed;
		if (outcome.pending > 0) {
			return;
		}
		const total = active.serverIds.length;
		const failedShare = total > 0 ? (outcome.failed / total) * 100 : 0;
		active.status = outcome.failed > 0 ? "failed" : "succeeded";
		if (failedShare > input.maxFailurePercent) {
			state.status = "halted";
			state.haltedReason = "failure_threshold";
			await logActivityForRollout(
				rollout,
				`Rollout halted: ${outcome.failed}/${total} servers failed in batch ${active.index}`
			);
			return;
		}
		const next = batches.find((batch) => batch.status === "pending");
		if (next) {
			next.runAfter = new Date(
				now.getTime() + input.batchIntervalSeconds * 1000
			);
		}
	}

	private async startBatch(
		rollout: FleetRolloutLean,
		batch: RolloutBatchFields,
		now: Date
	): Promise<void> {
		batch.status = "running";
		batch.startedAt = now;
		for (const serverId of batch.serverIds) {
			// A halt / cancel during a large batch stops further enqueues.
			if (!(await this.stillRunning(rollout._id))) {
				return;
			}
			try {
				await this.queue.enqueue(serverId, "redeploy", {
					context: {
						reason: "fleet_rollout",
						rolloutId: rollout._id.toString(),
					},
					priority: JOB_PRIORITY.fleet,
					rolloutId: rollout._id,
					runAfter: now,
				});
			} catch (error) {
				log.warn("rollout enqueue failed", {
					error: errorMessage(error),
					serverId,
				});
			}
		}
	}

	/** Count a running batch's outcomes. */
	private async settle(
		rollout: FleetRolloutLean,
		batch: RolloutBatchFields,
		now: Date
	): Promise<{ failed: number; pending: number; succeeded: number }> {
		const jobs = await ProvisionJob.find({
			rolloutId: rollout._id,
			serverId: { $in: batch.serverIds },
		})
			.sort({ createdAt: -1 })
			.select({ finishedAt: 1, serverId: 1, status: 1 })
			.lean()
			.exec();
		const latest = new Map<string, (typeof jobs)[number]>();
		for (const job of jobs) {
			const key = job.serverId.toString();
			if (!latest.has(key)) {
				latest.set(key, job);
			}
		}
		const servers = await GameServer.find({ _id: { $in: batch.serverIds } })
			.select({ _id: 1, agent: 1, agentConnected: 1, status: 1 })
			.lean<Pick<ServerLean, "_id" | "agent" | "agentConnected" | "status">[]>()
			.exec();
		const byId = new Map(
			servers.map((server) => [server._id.toString(), server])
		);
		const counts = { failed: 0, pending: 0, succeeded: 0 };
		for (const serverId of batch.serverIds) {
			const server = byId.get(serverId);
			// A server deleted meanwhile is not counted against the rollout.
			const outcome = server
				? serverOutcome(
						latest.get(serverId) ?? null,
						server,
						rollout,
						batch,
						now
					)
				: "succeeded";
			counts[outcome] += 1;
		}
		return counts;
	}
}

type ServerOutcome = "failed" | "pending" | "succeeded";

/**
 * Outcome of one batch server from its latest rollout job: failed jobs
 * fail, canceled ones (superseded by the owner) count as done, a finished
 * job succeeds once the agent is back on the target build and fails when
 * it is not after FLEET_RECONNECT_TIMEOUT_MS. Without a rollout job (its
 * enqueue failed) the server is judged by its build ({@link judgeByBuild}).
 */
function serverOutcome(
	job: { finishedAt?: Date | null; status: string } | null,
	server: Pick<ServerLean, "agent" | "agentConnected">,
	rollout: Pick<FleetRolloutLean, "targetBuildId">,
	batch: Pick<RolloutBatchFields, "startedAt">,
	now: Date
): ServerOutcome {
	if (!job) {
		return judgeByBuild(server, rollout, batch, now);
	}
	if (job.status === "failed") {
		return "failed";
	}
	if (job.status === "canceled") {
		return "succeeded";
	}
	if (job.status !== "succeeded") {
		return "pending";
	}
	if (
		server.agentConnected &&
		server.agent?.buildId === rollout.targetBuildId
	) {
		return "succeeded";
	}
	return job.finishedAt &&
		now.getTime() - new Date(job.finishedAt).getTime() >
			FLEET_RECONNECT_TIMEOUT_MS
		? "failed"
		: "pending";
}

/**
 * Outcome of a batch server without a rollout job: on the target build is
 * a success; otherwise failed once FLEET_RECONNECT_TIMEOUT_MS passed since
 * the batch started, pending before.
 */
function judgeByBuild(
	server: Pick<ServerLean, "agent" | "agentConnected">,
	rollout: Pick<FleetRolloutLean, "targetBuildId">,
	batch: Pick<RolloutBatchFields, "startedAt">,
	now: Date
): ServerOutcome {
	if (
		server.agentConnected &&
		server.agent?.buildId === rollout.targetBuildId
	) {
		return "succeeded";
	}
	const startedAt = batch.startedAt
		? new Date(batch.startedAt).getTime()
		: null;
	return startedAt !== null &&
		now.getTime() - startedAt > FLEET_RECONNECT_TIMEOUT_MS
		? "failed"
		: "pending";
}

async function logActivityForRollout(
	rollout: FleetRolloutLean,
	message: string
) {
	log.warn(message, { rolloutId: rollout._id.toString() });
	const first = rollout.batches[0]?.serverIds[0];
	if (first) {
		await logActivity({
			message,
			metadata: { rolloutId: rollout._id.toString() },
			serverId: first,
			type: "fleet.rollout_halted",
		});
	}
}
