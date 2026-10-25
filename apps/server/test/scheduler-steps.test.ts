import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import type { Backup } from "@alchemy/shared/protocol";
import {
	SCHEDULE_LOG_MAX_CHARS,
	type ScheduleStep,
} from "@alchemy/shared/schedules";

import { JobQueue } from "../src/provisioner/queue";
import { ServerBus } from "../src/realtime/bus";
import {
	appendLog,
	type RunnableSchedule,
	type RunOutcome,
	runSteps,
	type StepDeps,
	type StepTimings,
} from "../src/scheduler/steps";
import { ServerStore } from "../src/services/server-store";
import { RpcError } from "../src/tunnel/rpc";
import { createGameServer } from "./helpers/app";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";
import { waitFor } from "./helpers/wait";

/**
 * v7 M12: `runSteps` (unattended cron code) with a StepDeps fake and tiny
 * timings: backups (wait, rotate, timeout, offsite), hibernate / wake jobs,
 * agent waits and interruption. Asserts the outcome and the run log.
 */

let mongo: TestMongo | null = null;

beforeAll(async () => {
	mongo = await startTestMongo();
	if (mongo) {
		await createDb({ DATABASE_URL: mongo.uri });
		await syncIndexes();
	}
}, 300_000);

afterAll(async () => {
	if (mongo) {
		await closeDb();
		await mongo.stop();
	}
});

beforeEach(async () => {
	if (mongo) {
		await Promise.all([
			GameServer.deleteMany({}),
			ProvisionJob.deleteMany({}),
			ActivityLog.deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const TINY: StepTimings = {
	agentWaitMs: 50,
	backupWaitMs: 60,
	jobPollMs: 5,
	jobWaitMs: 2000,
};

type Handler = (params: Record<string, unknown>) => unknown;

interface Fake {
	calls: { method: string; params: Record<string, unknown> }[];
	connected: boolean;
	deps: StepDeps;
	features: Set<string>;
	handlers: Record<string, Handler>;
	online: boolean;
}

function fake(overrides: Partial<StepDeps> = {}): Fake {
	const bus = new ServerBus();
	const state: Fake = {
		calls: [],
		connected: true,
		deps: undefined as unknown as StepDeps,
		features: new Set(["disk-events", "players"]),
		handlers: {},
		online: true,
	};
	const hub: StepDeps["hub"] = {
		call: ((_id: string, method: string, params: Record<string, unknown>) => {
			state.calls.push({ method, params });
			if (!state.connected) {
				return Promise.reject(
					new RpcError("agent_offline", "Agent is not connected")
				);
			}
			const handler = state.handlers[method];
			try {
				return Promise.resolve(handler ? handler(params) : { ok: true });
			} catch (error) {
				return Promise.reject(error);
			}
		}) as StepDeps["hub"]["call"],
		hasFeature: (_id, feature) =>
			state.connected && state.features.has(feature),
		isConnected: () => state.connected,
		waitForConnection: () => Promise.resolve(state.online),
	};
	state.deps = {
		billing: { canRun: () => true },
		bus,
		hub,
		queue: new JobQueue(),
		store: new ServerStore(bus, { dnsZone: null }),
		...overrides,
	};
	return state;
}

function backup(fields: Partial<Backup> = {}): Backup {
	return {
		createdAt: Date.now(),
		id: "b-new",
		name: "Nightly",
		sizeBytes: 3 * 1024 * 1024,
		status: "ready",
		...fields,
	} as Backup;
}

async function run(
	f: Fake,
	serverId: string,
	steps: ScheduleStep[],
	options: {
		id?: string;
		onlyWhenEmpty?: boolean;
		signal?: AbortSignal;
		timings?: Partial<StepTimings>;
	} = {}
): Promise<{ lines: string[]; outcome: RunOutcome }> {
	const lines: string[] = [];
	const schedule: RunnableSchedule = {
		...(options.id ? { id: options.id } : {}),
		name: "Nightly",
		onlyWhenEmpty: options.onlyWhenEmpty ?? false,
		serverId,
		steps,
		timezone: "UTC",
	};
	const outcome = await runSteps(
		{
			deps: f.deps,
			log: (line) => lines.push(line),
			signal: options.signal ?? new AbortController().signal,
			timings: { ...TINY, ...options.timings },
		},
		schedule
	);
	return { lines, outcome };
}

/** Mark the server's newest job of `action` finished once it is queued. */
async function finishJob(
	serverId: string,
	action: "hibernate" | "wake",
	status: "failed" | "succeeded",
	error: string | null = null
): Promise<void> {
	await waitFor(() => ProvisionJob.exists({ action, serverId }), {
		message: `${action} job`,
	});
	await ProvisionJob.updateMany(
		{ action, serverId },
		{ $set: { error, status } }
	).exec();
}

describe("v7 M12: scheduler steps", () => {
	itMongo("backup waits for the ready event, then rotates", async () => {
		const server = await createGameServer("owner", { name: "Alpha" });
		const serverId = server._id.toString();
		const f = fake();
		const own = (id: string, createdAt: number) =>
			backup({ createdAt, id, scheduleId: "sched-1" });
		f.handlers["backup.create"] = (params) => {
			expect(params.scheduleId).toBe("sched-1");
			// Ready arrives as a `backup` event after the create answered.
			queueMicrotask(() =>
				f.deps.bus.publish(serverId, {
					backup: backup({ scheduleId: "sched-1" }),
					type: "backup",
				})
			);
			return backup({ scheduleId: "sched-1", status: "creating" });
		};
		f.handlers["backup.list"] = () => ({
			backups: [
				own("b-new", 400),
				own("b-3", 300),
				own("b-2", 200),
				own("b-1", 100),
				backup({ createdAt: 50, id: "manual" }),
			],
		});
		const { lines, outcome } = await run(
			f,
			serverId,
			[{ keepLast: 2, nameTemplate: "Nightly", type: "backup" }],
			{ id: "sched-1" }
		);
		expect(outcome.status).toBe("succeeded");
		const deleted = f.calls
			.filter((call) => call.method === "backup.delete")
			.map((call) => call.params.id);
		expect(deleted).toEqual(["b-2", "b-1"]);
		expect(lines).toEqual([
			"[1/1] backup: Nightly (3 MiB); removed 2 older backups of this schedule",
		]);
	});

	itMongo("a backup that never finishes times out", async () => {
		const server = await createGameServer("owner");
		const f = fake();
		f.handlers["backup.create"] = () => backup({ status: "creating" });
		f.handlers["backup.list"] = () => ({
			backups: [backup({ status: "creating" })],
		});
		const { lines, outcome } = await run(f, server._id.toString(), [
			{ nameTemplate: "Nightly", type: "backup" },
			{ command: "say done", type: "command" },
		]);
		expect(outcome.status).toBe("failed");
		expect(lines).toEqual([
			"[1/2] backup: failed: Timed out waiting for the backup",
			"1 remaining step skipped",
		]);
	});

	itMongo("a failed backup fails the run", async () => {
		const server = await createGameServer("owner");
		const f = fake();
		f.handlers["backup.create"] = () =>
			backup({ error: "disk full", status: "failed" });
		const { lines, outcome } = await run(f, server._id.toString(), [
			{ nameTemplate: "Nightly", type: "backup" },
		]);
		expect(outcome.status).toBe("failed");
		expect(lines[0]).toBe(
			'[1/1] backup: failed: Backup "Nightly" failed: disk full'
		);
	});

	itMongo("offsite copy: success, failure and not configured", async () => {
		const server = await createGameServer("owner");
		const serverId = server._id.toString();
		const uploads: unknown[] = [];
		const ok = fake({
			offsite: {
				enabled: true,
				rotateSchedule: () => Promise.resolve(1),
				upload: (...args: unknown[]) => {
					uploads.push(args);
					return Promise.resolve({}) as never;
				},
			} as unknown as StepDeps["offsite"],
		});
		ok.handlers["backup.create"] = () => backup();
		ok.handlers["backup.list"] = () => ({ backups: [] });
		const copied = await run(
			ok,
			serverId,
			[{ keepLast: 3, nameTemplate: "Nightly", offsite: true, type: "backup" }],
			{ id: "sched-2" }
		);
		expect(copied.outcome.status).toBe("succeeded");
		expect(copied.lines[0]).toBe(
			"[1/1] backup: Nightly (3 MiB); copied offsite (removed 1 older offsite copy)"
		);
		expect(uploads).toEqual([
			[serverId, "b-new", { reason: "schedule", scheduleId: "sched-2" }],
		]);

		const failing = fake({
			offsite: {
				enabled: true,
				rotateSchedule: () => Promise.resolve(0),
				// A plain Error maps to the generic message (no internals in run logs).
				upload: () => Promise.reject(new Error("bucket unreachable")),
			} as unknown as StepDeps["offsite"],
		});
		failing.handlers["backup.create"] = () => backup();
		const failed = await run(failing, serverId, [
			{ nameTemplate: "Nightly", offsite: true, type: "backup" },
		]);
		expect(failed.outcome.status).toBe("failed");
		expect(failed.lines[0]).toBe(
			"[1/1] backup: failed: Offsite copy failed: Internal server error"
		);

		const off = fake();
		off.handlers["backup.create"] = () => backup();
		const disabled = await run(off, serverId, [
			{ nameTemplate: "Nightly", offsite: true, type: "backup" },
		]);
		expect(disabled.lines[0]).toBe(
			"[1/1] backup: failed: Offsite backups are not configured on this platform"
		);
	});

	itMongo("hibernate enqueues a job and waits for it", async () => {
		const server = await createGameServer("owner", { status: "active" });
		const serverId = server._id.toString();
		const f = fake();
		const running = run(f, serverId, [{ type: "hibernate" }]);
		await finishJob(serverId, "hibernate", "succeeded");
		const { lines, outcome } = await running;
		expect(outcome.status).toBe("succeeded");
		expect(lines).toEqual(["[1/1] hibernate: hibernated"]);
		const fresh = await GameServer.findById(serverId).lean();
		expect(fresh?.desiredState).toBe("hibernated");
	});

	itMongo("a failed hibernate job fails the step", async () => {
		const server = await createGameServer("owner", { status: "active" });
		const serverId = server._id.toString();
		const running = run(fake(), serverId, [{ type: "hibernate" }]);
		await finishJob(serverId, "hibernate", "failed", "stack exploded");
		const { lines, outcome } = await running;
		expect(outcome.status).toBe("failed");
		expect(lines[0]).toBe(
			"[1/1] hibernate: failed: hibernate failed: stack exploded"
		);
	});

	itMongo("a job that never finishes times out", async () => {
		const server = await createGameServer("owner", { status: "active" });
		const { lines, outcome } = await run(
			fake(),
			server._id.toString(),
			[{ type: "hibernate" }],
			{ timings: { jobWaitMs: 20 } }
		);
		expect(outcome.status).toBe("failed");
		expect(lines[0]).toBe(
			"[1/1] hibernate: failed: Timed out after 0 min waiting for hibernate"
		);
	});

	itMongo("wake enqueues a job, then waits for the agent", async () => {
		const server = await createGameServer("owner", {
			desiredState: "hibernated",
			status: "hibernated",
		});
		const serverId = server._id.toString();
		const f = fake();
		const running = run(f, serverId, [{ type: "wake" }]);
		await finishJob(serverId, "wake", "succeeded");
		const { lines, outcome } = await running;
		expect(outcome.status).toBe("succeeded");
		expect(lines).toEqual(["[1/1] wake: server is online"]);

		const awake = await createGameServer("owner", { status: "active" });
		const again = await run(f, awake._id.toString(), [{ type: "wake" }]);
		expect(again.lines).toEqual(["[1/1] wake: already running"]);
	});

	itMongo("waitForAgent times out", async () => {
		const server = await createGameServer("owner", {
			desiredState: "hibernated",
			status: "hibernated",
		});
		const serverId = server._id.toString();
		const f = fake();
		f.online = false;
		const running = run(f, serverId, [{ type: "wake" }]);
		await finishJob(serverId, "wake", "succeeded");
		const { lines, outcome } = await running;
		expect(outcome.status).toBe("failed");
		expect(lines[0]).toBe(
			"[1/1] wake: failed: The server did not come online in time"
		);
	});

	itMongo("an abort interrupts a wait and skips the rest", async () => {
		const server = await createGameServer("owner");
		const controller = new AbortController();
		const running = run(
			fake(),
			server._id.toString(),
			[
				{ seconds: 60, type: "wait" },
				{ command: "say hi", type: "command" },
			],
			{ signal: controller.signal }
		);
		controller.abort();
		const { lines, outcome } = await running;
		expect(outcome.status).toBe("failed");
		expect(lines).toEqual([
			"[1/2] wait: failed: Interrupted",
			"1 remaining step skipped",
		]);
		const before = await run(
			fake(),
			server._id.toString(),
			[{ command: "say hi", type: "command" }],
			{ signal: controller.signal }
		);
		expect(before.lines).toEqual(["[1/1] command: not run (interrupted)"]);
	});

	itMongo("onlyWhenEmpty, power, command and a deleted server", async () => {
		const server = await createGameServer("owner", { status: "active" });
		const serverId = server._id.toString();
		const f = fake();
		f.handlers["players.list"] = () => ({
			fetchedAt: Date.now(),
			max: 20,
			online: 2,
			players: [],
			source: "rcon",
			supported: true,
		});
		const skipped = await run(f, serverId, [{ seconds: 0, type: "wait" }], {
			onlyWhenEmpty: true,
		});
		expect(skipped.outcome.status).toBe("skipped");
		expect(skipped.lines).toEqual(["Skipped: 2 players online"]);

		// Unknown player count while the game is up: never treated as empty.
		f.features.delete("players");
		f.handlers["status.get"] = () => ({ state: "running", stats: null });
		const unknown = await run(f, serverId, [{ seconds: 0, type: "wait" }], {
			onlyWhenEmpty: true,
		});
		expect(unknown.outcome.status).toBe("failed");
		expect(unknown.lines[0]).toBe(
			"Could not check online players: Could not determine online players"
		);

		const power = await run(f, serverId, [
			{ action: "restart", type: "power" },
			{ command: "say hi", type: "command" },
		]);
		expect(power.lines).toEqual([
			"[1/2] power: restart sent",
			"[2/2] command: say hi",
		]);

		f.connected = false;
		const offline = await run(f, serverId, [
			{ command: "say hi", type: "command" },
		]);
		expect(offline.lines[0]).toBe(
			"[1/1] command: failed: Server is not running"
		);

		await GameServer.updateOne(
			{ _id: serverId },
			{ $set: { status: "deleted" } }
		);
		const gone = await run(f, serverId, [{ type: "hibernate" }]);
		expect(gone.lines[0]).toBe(
			"[1/1] hibernate: failed: Server no longer exists"
		);
	});

	itMongo("appendLog keeps the newest lines", () => {
		let log = "";
		for (let i = 0; i < 2000; i += 1) {
			log = appendLog(log, `line ${i} ${"x".repeat(20)}`);
		}
		expect(log.length).toBeLessThanOrEqual(SCHEDULE_LOG_MAX_CHARS);
		expect(log.startsWith("[… earlier lines truncated …]\n")).toBe(true);
		expect(log.endsWith(`line 1999 ${"x".repeat(20)}`)).toBe(true);
		return Promise.resolve();
	});
});
