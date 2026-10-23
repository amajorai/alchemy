import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { Schedule } from "@alchemy/db/models/schedule.model";
import type { ScheduleStep } from "@alchemy/shared/schedules";

import { JobQueue } from "../src/provisioner/queue";
import { ServerBus } from "../src/realtime/bus";
import { nextRun, validateCron } from "../src/scheduler/cron";
import { Scheduler } from "../src/scheduler/scheduler";
import type { StepDeps } from "../src/scheduler/steps";
import { ServerStore } from "../src/services/server-store";
import { RpcError } from "../src/tunnel/rpc";
import { createGameServer } from "./helpers/app";
import { startTestMongo, type TestMongo } from "./helpers/mongo";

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
			Schedule.deleteMany({}),
			ActivityLog.deleteMany({}),
		]);
	}
});

const itMongo = (name: string, fn: () => Promise<void>) =>
	test(name, async () => {
		if (!mongo) {
			return;
		}
		await fn();
	}, 60_000);

interface FakeAgent {
	calls: { method: string; params: unknown }[];
	connected: boolean;
	online: number;
}

function makeDeps(agent: FakeAgent): StepDeps {
	const bus = new ServerBus();
	const store = new ServerStore(bus, { dnsZone: null });
	const hub: StepDeps["hub"] = {
		call: ((_serverId: string, method: string, params: unknown) => {
			agent.calls.push({ method, params });
			if (!agent.connected) {
				return Promise.reject(
					new RpcError("agent_offline", "Agent is not connected")
				);
			}
			if (method === "players.list") {
				return Promise.resolve({
					fetchedAt: Date.now(),
					max: 20,
					online: agent.online,
					players: [],
					source: "rcon",
					supported: true,
				});
			}
			return Promise.resolve({ ok: true });
		}) as StepDeps["hub"]["call"],
		hasFeature: () => agent.connected,
		isConnected: () => agent.connected,
		waitForConnection: () => Promise.resolve(agent.connected),
	};
	return {
		billing: { canRun: () => true },
		bus,
		hub,
		queue: new JobQueue(),
		store,
	};
}

function createSchedule(
	serverId: string,
	steps: ScheduleStep[],
	fields: Record<string, unknown> = {}
) {
	return Schedule.create({
		cron: "0 4 * * *",
		enabled: true,
		name: "Nightly",
		nextRunAt: new Date(Date.now() - 60_000),
		serverId,
		steps,
		timezone: "UTC",
		userId: "owner",
		...fields,
	});
}

describe("cron helpers", () => {
	test("nextRun and validateCron", () => {
		const after = new Date("2026-10-23T10:00:00Z");
		expect(nextRun("0 4 * * *", "UTC", after)?.toISOString()).toBe(
			"2026-10-24T04:00:00.000Z"
		);
		expect(validateCron("0 4 * * *", "Europe/Berlin")).toBeNull();
		expect(validateCron("* * * * *", "UTC")).toContain("at most every");
		expect(validateCron("61 * * * *", "UTC")).toContain("Invalid cron");
		expect(validateCron("0 0 30 2 *", "UTC")).toBe(
			"This cron expression never fires"
		);
	});

	test("DST: 0 2 * * * Europe/Berlin across the March change is monotonic", () => {
		let cursor = new Date("2026-03-27T00:00:00Z");
		const runs: Date[] = [];
		for (let i = 0; i < 5; i += 1) {
			const next = nextRun("0 2 * * *", "Europe/Berlin", cursor);
			expect(next).not.toBeNull();
			runs.push(next as Date);
			cursor = next as Date;
		}
		for (let i = 1; i < runs.length; i += 1) {
			expect((runs[i] as Date).getTime()).toBeGreaterThan(
				(runs[i - 1] as Date).getTime()
			);
		}
	});
});

describe("scheduler (mongo)", () => {
	itMongo("two instances: exactly one claims a due schedule", async () => {
		const agent: FakeAgent = { calls: [], connected: true, online: 0 };
		const deps = makeDeps(agent);
		const server = await createGameServer("owner");
		await createSchedule(server._id.toString(), [
			{ command: "say hello", type: "command" },
		]);
		const a = new Scheduler(deps, { instanceId: "a" });
		const b = new Scheduler(deps, { instanceId: "b" });
		const now = new Date();
		const started = await Promise.all([a.tick(now), b.tick(now)]);
		expect(started[0] + started[1]).toBe(1);
		await Promise.all([a.drain(), b.drain()]);
		expect(
			agent.calls.filter((c) => c.method === "console.command")
		).toHaveLength(1);
		const done = await Schedule.findOne({}).exec();
		expect(done?.lastRun?.status).toBe("succeeded");
		expect(done?.lastRun?.log).toBe("[1/1] command: say hello");
		expect(done?.lockedBy).toBeNull();
		// A second tick finds nothing due (nextRunAt advanced at claim time).
		expect(await a.tick(now)).toBe(0);
	});

	itMongo("advances nextRunAt to the next slot when claiming", async () => {
		const agent: FakeAgent = { calls: [], connected: true, online: 0 };
		const deps = makeDeps(agent);
		const server = await createGameServer("owner");
		await createSchedule(
			server._id.toString(),
			[{ command: "save-all", type: "command" }],
			{ nextRunAt: new Date("2026-10-23T04:00:00Z") }
		);
		const scheduler = new Scheduler(deps, { instanceId: "x" });
		const now = new Date("2026-10-23T10:00:00Z");
		expect(await scheduler.tick(now)).toBe(1);
		await scheduler.drain();
		const doc = await Schedule.findOne({}).exec();
		expect(doc?.nextRunAt?.toISOString()).toBe("2026-10-24T04:00:00.000Z");
		const activity = await ActivityLog.findOne({ type: "schedule.run" }).exec();
		expect(activity?.metadata).toMatchObject({
			createdBy: "owner",
			status: "succeeded",
			trigger: "schedule",
		});
	});

	itMongo("onlyWhenEmpty skips the run while players are online", async () => {
		const agent: FakeAgent = { calls: [], connected: true, online: 3 };
		const deps = makeDeps(agent);
		const server = await createGameServer("owner");
		await createSchedule(
			server._id.toString(),
			[{ command: "restart", type: "command" }],
			{ onlyWhenEmpty: true }
		);
		const scheduler = new Scheduler(deps, { instanceId: "x" });
		await scheduler.tick();
		await scheduler.drain();
		const doc = await Schedule.findOne({}).exec();
		expect(doc?.lastRun?.status).toBe("skipped");
		expect(doc?.lastRun?.log).toBe("Skipped: 3 players online");
		expect(agent.calls.some((c) => c.method === "console.command")).toBe(false);
	});

	itMongo("a failing step fails the run and skips the rest", async () => {
		const agent: FakeAgent = { calls: [], connected: false, online: 0 };
		const deps = makeDeps(agent);
		const server = await createGameServer("owner");
		await createSchedule(server._id.toString(), [
			{ command: "say bye", type: "command" },
			{ seconds: 1, type: "wait" },
		]);
		const scheduler = new Scheduler(deps, { instanceId: "x" });
		await scheduler.tick();
		await scheduler.drain();
		const doc = await Schedule.findOne({}).exec();
		expect(doc?.lastRun?.status).toBe("failed");
		expect(doc?.lastRun?.log).toBe(
			"[1/2] command: failed: Server is not running\n1 remaining step skipped"
		);
	});

	itMongo("run now uses the same lock (409 busy while running)", async () => {
		const agent: FakeAgent = { calls: [], connected: true, online: 0 };
		const deps = makeDeps(agent);
		const server = await createGameServer("owner");
		const schedule = await createSchedule(
			server._id.toString(),
			[{ seconds: 1, type: "wait" }],
			{ enabled: false, nextRunAt: null }
		);
		const scheduler = new Scheduler(deps, { instanceId: "x" });
		const running = await scheduler.runNow(schedule._id.toString(), "member");
		expect(running.lastRun?.status).toBe("running");
		expect(running.lastRun?.trigger).toBe("manual");
		await expect(
			scheduler.runNow(schedule._id.toString(), "member")
		).rejects.toMatchObject({ code: "busy", status: 409 });
		await scheduler.drain();
		const doc = await Schedule.findOne({}).exec();
		expect(doc?.lastRun?.status).toBe("succeeded");
		expect(doc?.lastRun?.log).toBe("[1/1] wait: 1s");
		// Disabled schedules keep no next run.
		expect(doc?.nextRunAt).toBeNull();
	});

	itMongo(
		"an expired lease can be taken over by another instance",
		async () => {
			const agent: FakeAgent = { calls: [], connected: true, online: 0 };
			const deps = makeDeps(agent);
			const server = await createGameServer("owner");
			await createSchedule(
				server._id.toString(),
				[{ command: "say recovered", type: "command" }],
				{ lockedBy: "dead", lockedUntil: new Date(Date.now() - 1000) }
			);
			const scheduler = new Scheduler(deps, { instanceId: "alive" });
			expect(await scheduler.tick()).toBe(1);
			await scheduler.drain();
			expect((await Schedule.findOne({}).exec())?.lastRun?.status).toBe(
				"succeeded"
			);
		}
	);
});
