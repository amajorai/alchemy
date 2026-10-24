import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";
import { WakerNode } from "@alchemy/db/models/waker-node.model";
import type { HealthLiveDto, HealthReadyDto } from "@alchemy/shared/api";
import { Hono } from "hono";
import mongoose from "mongoose";

import { createLogger, errorMessage } from "../lib/logger";
import type { AppDeps, LoopSource, RuntimeState } from "../types";

const log = createLogger("routes.health");

/** Mongo ping budget of the readiness probe. */
export const MONGO_PING_TIMEOUT_MS = 2000;
/** A loop whose last tick is older than this many intervals is stale. */
export const STALE_INTERVALS = 3;
const HOUR_MS = 60 * 60_000;
/** `platform_meta` document holding `lastBackupAt.{state,mongo}` (H13 timers). */
const PLATFORM_META_COLLECTION = "platform_meta";
const BACKUPS_DOC_ID = "backups";

async function pingMongo(): Promise<{ latencyMs: number | null; ok: boolean }> {
	const started = Date.now();
	const { db } = mongoose.connection;
	if (!db || mongoose.connection.readyState !== 1) {
		return { latencyMs: null, ok: false };
	}
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		await Promise.race([
			db.admin().ping(),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("ping timed out")),
					MONGO_PING_TIMEOUT_MS
				);
			}),
		]);
		return { latencyMs: Date.now() - started, ok: true };
	} catch {
		return { latencyMs: null, ok: false };
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}

/** Whether a loop missed STALE_INTERVALS ticks (never-ticked loops count from boot). */
export function isLoopStale(
	loop: LoopSource | undefined,
	startedAt: Date,
	now = new Date()
): boolean {
	if (!loop) {
		return false;
	}
	const last = loop.lastTickAt ?? startedAt;
	return now.getTime() - last.getTime() > loop.intervalMs * STALE_INTERVALS;
}

const iso = (date: Date | null | undefined): string | null =>
	date ? new Date(date).toISOString() : null;

interface DbFacts {
	agentsOutdated: number | null;
	lastStateBackupAt: string | null;
	oldestQueuedAgeSec: number | null;
	pendingOlderThan1h: number;
	queued: number;
	running: number;
	unreachable: number;
	wakers: Record<string, number>;
}

async function readDbFacts(
	now: Date,
	agentBuildId: string | null
): Promise<DbFacts> {
	const [
		queued,
		running,
		oldest,
		pending,
		unreachable,
		wakers,
		meta,
		outdated,
	] = await Promise.all([
		ProvisionJob.countDocuments({ status: "queued" }).exec(),
		ProvisionJob.countDocuments({ status: "running" }).exec(),
		ProvisionJob.findOne({ status: "queued" })
			.sort({ createdAt: 1 })
			.select({ createdAt: 1 })
			.lean()
			.exec(),
		// A bucket whose hour ended over an hour ago and is still unreported.
		UsageRecord.countDocuments({
			periodStart: { $lt: new Date(now.getTime() - 2 * HOUR_MS) },
			status: "pending",
		}).exec(),
		GameServer.countDocuments({ status: "unreachable" }).exec(),
		WakerNode.find().select({ lastSeenAt: 1, location: 1 }).lean().exec(),
		mongoose.connection
			.collection<{ _id: string; lastBackupAt?: { state?: Date } }>(
				PLATFORM_META_COLLECTION
			)
			.findOne({ _id: BACKUPS_DOC_ID }),
		// v4 F4: connected agents running another build than the current one.
		agentBuildId
			? GameServer.countDocuments({
					"agent.buildId": { $ne: agentBuildId },
					agentConnected: true,
				}).exec()
			: Promise.resolve(null),
	]);
	return {
		agentsOutdated: outdated,
		lastStateBackupAt: iso(meta?.lastBackupAt?.state ?? null),
		oldestQueuedAgeSec: oldest
			? Math.max(
					0,
					Math.round((now.getTime() - oldest.createdAt.getTime()) / 1000)
				)
			: null,
		pendingOlderThan1h: pending,
		queued,
		running,
		unreachable,
		wakers: Object.fromEntries(
			wakers.map((waker) => [
				waker.location,
				Math.max(
					0,
					Math.round(
						(now.getTime() - new Date(waker.lastSeenAt).getTime()) / 1000
					)
				),
			])
		),
	};
}

const EMPTY_FACTS: DbFacts = {
	agentsOutdated: null,
	lastStateBackupAt: null,
	oldestQueuedAgeSec: null,
	pendingOlderThan1h: 0,
	queued: 0,
	running: 0,
	unreachable: 0,
	wakers: {},
};

/** Build the readiness report (v3 H12). */
export async function readiness(
	deps: Pick<AppDeps, "config" | "hub" | "scheduler"> & {
		runtime?: RuntimeState;
	},
	now = new Date()
): Promise<HealthReadyDto> {
	const { runtime } = deps;
	const startedAt = runtime?.startedAt ?? now;
	const mongo = await pingMongo();
	let facts = EMPTY_FACTS;
	if (mongo.ok) {
		try {
			facts = await readDbFacts(now, deps.config.agentBuildId);
		} catch (error) {
			log.warn("readiness queries failed", { error: errorMessage(error) });
		}
	}
	const loops = runtime?.loops ?? {};
	const stale = (["provisioner", "scheduler", "usage"] as const).filter(
		(name) => isLoopStale(loops[name], startedAt, now)
	);
	const draining = runtime?.draining ?? false;
	return {
		agents: {
			connected: deps.hub.connectedServerIds().length,
			unreachable: facts.unreachable,
		},
		...(facts.agentsOutdated === null
			? {}
			: { agentsOutdated: facts.agentsOutdated }),
		draining,
		mongo,
		ok: mongo.ok && stale.length === 0 && !draining,
		provisioner: {
			lastTickAt: iso(loops.provisioner?.lastTickAt ?? null),
			oldestQueuedAgeSec: facts.oldestQueuedAgeSec,
			queued: facts.queued,
			running: facts.running,
		},
		scheduler: {
			lastTickAt: iso(
				loops.scheduler?.lastTickAt ?? deps.scheduler.lastTickAt ?? null
			),
		},
		state: {
			kind: deps.config.alchemyState.kind,
			lastBackupAt: facts.lastStateBackupAt,
		},
		usage: { pendingOlderThan1h: facts.pendingOlderThan1h },
		wakers: facts.wakers,
	};
}

/** `/health`, `/health/live` and `/health/ready` (no auth). */
export function createHealthRoutes(deps: AppDeps) {
	const app = new Hono();
	app.get("/health", (c) =>
		c.json({
			agentsConnected: deps.hub.connectedServerIds().length,
			billingMode: deps.config.billingMode,
			draining: deps.runtime?.draining ?? false,
			ok: true,
			provisioner: deps.config.provisionerDriver,
		})
	);
	app.get("/health/live", (c) => c.json({ ok: true } satisfies HealthLiveDto));
	app.get("/health/ready", async (c) => {
		const report = await readiness(deps);
		return c.json(report, report.ok ? 200 : 503);
	});
	return app;
}
