import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { AGENT_CONNECT_PATH } from "@alchemy/shared/protocol";
import { websocket } from "hono/bun";

import { hashToken } from "../src/lib/tokens";
import type {
	DriverContext,
	DriverResult,
	ProvisionDriver,
} from "../src/provisioner/drivers/types";
import { JobQueue } from "../src/provisioner/queue";
import { ProvisionerWorker } from "../src/provisioner/worker";
import { ServerBus } from "../src/realtime/bus";
import { ServerStore } from "../src/services/server-store";
import { createAgentHooks } from "../src/tunnel/agent-hooks";
import { TunnelHub } from "../src/tunnel/hub";
import { createTunnelRoutes } from "../src/tunnel/route";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";
import { waitFor } from "./helpers/wait";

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

/** Driver whose behaviour each test scripts. */
class FakeDriver implements ProvisionDriver {
	readonly name = "local" as const;
	calls: { action: string; token: string }[] = [];
	failuresLeft = 0;
	onRun: ((ctx: DriverContext) => Promise<void>) | null = null;

	async run(ctx: DriverContext): Promise<DriverResult> {
		this.calls.push({ action: ctx.action, token: ctx.agentToken });
		ctx.log(`fake ${ctx.action}`);
		await this.onRun?.(ctx);
		if (this.failuresLeft > 0) {
			this.failuresLeft -= 1;
			throw new Error("hetzner exploded");
		}
		return { hetzner: { serverId: "123" }, ipv4: "10.0.0.1" };
	}
}

function makeWorld() {
	const bus = new ServerBus();
	const store = new ServerStore(bus, { dnsZone: null });
	const queue = new JobQueue();
	let hub: TunnelHub | null = null;
	hub = new TunnelHub(
		createAgentHooks({
			bus,
			getHub: () => hub as TunnelHub,
			queue,
			store,
			unreachableAfterMs: 50,
		})
	);
	const driver = new FakeDriver();
	const worker = new ProvisionerWorker({ bus, driver, hub, queue, store });
	return { bus, driver, hub, queue, store, worker };
}

function createServer(
	fields: Partial<Record<string, unknown>> = {}
): Promise<GameServerDoc> {
	return GameServer.create({
		desiredState: "running",
		gameId: "minecraft-java",
		location: "fsn1",
		name: "Test server",
		planId: "ember",
		slug: `mc-${Math.random().toString(36).slice(2, 10)}`,
		status: "queued",
		userId: "user-1",
		...fields,
	});
}

/** Claim + run every runnable job until the queue is idle. */
async function runQueue(worker: ProvisionerWorker): Promise<void> {
	for (let i = 0; i < 20; i += 1) {
		const started = await worker.tick();
		await worker.settle();
		if (started === 0) {
			return;
		}
	}
}

const itMongo = mongoTest(() => mongo);

describe("provisioner (mongo)", () => {
	itMongo(
		"deploy without agent -> provisioning; token hash rotated and promoted",
		async () => {
			const { driver, queue, worker } = makeWorld();
			const server = await createServer();
			await queue.enqueue(server._id.toString(), "deploy");
			await queue.enqueue(server._id.toString(), "deploy"); // idempotent
			expect(await ProvisionJob.countDocuments()).toBe(1);
			await runQueue(worker);
			const fresh = await GameServer.findById(server._id).lean();
			expect(fresh?.status).toBe("provisioning");
			expect(fresh?.statusMessage).toContain("waiting for the agent");
			expect(fresh?.ipv4).toBe("10.0.0.1");
			expect(fresh?.hetzner.serverId).toBe("123");
			expect(fresh?.agentTokenHash).toBe(
				hashToken(driver.calls[0]?.token ?? "")
			);
			expect(fresh?.agentTokenHashNext).toBeNull();
			const job = await ProvisionJob.findOne().lean();
			expect(job?.status).toBe("succeeded");
			expect(job?.log).toContain("fake deploy");
		}
	);

	itMongo(
		"retries with backoff then marks error after maxAttempts",
		async () => {
			const { driver, queue, worker } = makeWorld();
			driver.failuresLeft = 10;
			const server = await createServer();
			const serverId = server._id.toString();
			await queue.enqueue(serverId, "deploy");
			await runQueue(worker);
			let job = await ProvisionJob.findOne().lean();
			expect(job?.status).toBe("queued");
			expect(job?.attempts).toBe(1);
			expect(
				(await GameServer.findById(serverId).lean())?.statusMessage
			).toContain("retrying");
			for (let i = 0; i < 2; i += 1) {
				await ProvisionJob.updateOne({}, { $set: { runAfter: new Date(0) } });
				await runQueue(worker);
			}
			job = await ProvisionJob.findOne().lean();
			expect(job?.status).toBe("failed");
			expect(job?.attempts).toBe(3);
			expect(job?.error).toContain("hetzner exploded");
			const fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.status).toBe("error");
			expect(fresh?.agentTokenHashNext).toBeNull();
			expect(driver.calls).toHaveLength(3);
		}
	);

	itMongo(
		"jobs of one server are serialized in order; hibernate then destroy",
		async () => {
			const { driver, queue, worker } = makeWorld();
			const server = await createServer({ status: "active" });
			const serverId = server._id.toString();
			const order: string[] = [];
			driver.onRun = async (ctx) => {
				order.push(`start:${ctx.action}`);
				const running = await ProvisionJob.countDocuments({
					serverId: server._id,
					status: "running",
				});
				expect(running).toBe(1);
				await Bun.sleep(20);
				order.push(`end:${ctx.action}`);
			};
			await queue.enqueue(serverId, "hibernate");
			await queue.enqueue(serverId, "destroy");
			await runQueue(worker);
			expect(order).toEqual([
				"start:hibernate",
				"end:hibernate",
				"start:destroy",
				"end:destroy",
			]);
			const fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.status).toBe("deleted");
			expect(fresh?.deletedAt).toBeInstanceOf(Date);
			expect(fresh?.agentTokenHash).toBeNull();
		}
	);

	itMongo("suspended servers hibernate into 'suspended'", async () => {
		const { queue, worker } = makeWorld();
		const server = await createServer({
			desiredState: "hibernated",
			status: "active",
			suspendedAt: new Date(),
		});
		await queue.enqueue(server._id.toString(), "hibernate");
		await runQueue(worker);
		expect((await GameServer.findById(server._id).lean())?.status).toBe(
			"suspended"
		);
	});

	itMongo("stale running jobs are recovered", async () => {
		const server = await createServer();
		await ProvisionJob.create({
			action: "deploy",
			lockedAt: new Date(Date.now() - 2 * 60 * 60_000),
			lockedBy: "other-host:1:x",
			serverId: server._id,
			status: "running",
		});
		const recovered = await new JobQueue().recoverStale(
			"this-host:",
			"this-host:2:y",
			60_000
		);
		expect(recovered).toBe(1);
		expect((await ProvisionJob.findOne().lean())?.status).toBe("queued");
	});
});

describe("agent tunnel over a real WebSocket (mongo)", () => {
	itMongo(
		"authenticates before upgrade, welcomes, serves RPC and auto-hibernates on idle",
		async () => {
			const { bus, hub, queue } = makeWorld();
			const token = "t".repeat(43);
			const server = await createServer({
				agentTokenHash: hashToken(token),
				autoHibernate: { enabled: true, idleMinutes: 5 },
				status: "provisioning",
			});
			const serverId = server._id.toString();
			const routes = createTunnelRoutes(hub);
			const http = Bun.serve({
				fetch: routes.fetch,
				hostname: "127.0.0.1",
				port: 0,
				websocket,
			});
			const url = `ws://127.0.0.1:${http.port}${AGENT_CONNECT_PATH}`;
			try {
				const denied = await fetch(
					`http://127.0.0.1:${http.port}${AGENT_CONNECT_PATH}`,
					{
						headers: {
							Authorization: "Bearer wrong",
							Connection: "Upgrade",
							Upgrade: "websocket",
							"X-Server-Id": serverId,
						},
					}
				);
				expect(denied.status).toBe(401);

				const frames: Record<string, unknown>[] = [];
				const ws = new WebSocket(url, {
					headers: {
						Authorization: `Bearer ${token}`,
						"X-Server-Id": serverId,
					},
				} as unknown as string[]);
				ws.addEventListener("message", (event) => {
					const frame = JSON.parse(String(event.data));
					frames.push(frame);
					if (frame.type === "rpc" && frame.method === "console.history") {
						ws.send(
							JSON.stringify({
								id: frame.id,
								ok: true,
								result: { lines: ["old line"] },
								type: "rpc_result",
							})
						);
					}
					if (frame.type === "rpc" && frame.method === "power.start") {
						ws.send(
							JSON.stringify({
								id: frame.id,
								ok: true,
								result: { ok: true },
								type: "rpc_result",
							})
						);
					}
				});
				await new Promise((resolve, reject) => {
					ws.addEventListener("open", resolve, { once: true });
					ws.addEventListener("error", reject, { once: true });
				});
				const seen: string[] = [];
				bus.subscribe(serverId, (m) => seen.push(m.type));
				ws.send(
					JSON.stringify({
						agentVersion: "test",
						hostname: "gs-vm",
						protocolVersion: 1,
						publicIpv4: "5.6.7.8",
						publicIpv6: null,
						serverId,
						state: "running",
						type: "hello",
					})
				);
				expect(await hub.waitForConnection(serverId, 5000)).toBe(true);
				for (
					let i = 0;
					i < 50 && !frames.some((f) => f.type === "welcome");
					i += 1
				) {
					await Bun.sleep(20);
				}
				const welcome = frames.find((f) => f.type === "welcome") as {
					config: { memoryLimitMb: number };
				};
				expect(welcome.config.memoryLimitMb).toBe(8192 - 768);
				const fresh = await GameServer.findById(serverId).lean();
				expect(fresh?.status).toBe("active");
				expect(fresh?.agentConnected).toBe(true);
				expect(fresh?.ipv4).toBe("5.6.7.8");

				expect(await hub.call(serverId, "power.start", {})).toEqual({
					ok: true,
				});
				await Bun.sleep(50);
				expect(bus.consoleTail(serverId)).toEqual(["old line"]);

				ws.send(
					JSON.stringify({
						payload: { event: "console", lines: ["hello"] },
						ts: Date.now(),
						type: "event",
					})
				);
				ws.send(
					JSON.stringify({
						payload: { event: "idle", idleSeconds: 6 * 60 },
						ts: Date.now(),
						type: "event",
					})
				);
				await waitFor(() => bus.consoleTail(serverId).includes("hello"), {
					message: "the console line",
				});
				await waitFor(() => queue.hasPendingJob(serverId, ["hibernate"]), {
					message: "the idle hibernate",
				});
				await waitFor(
					() => seen.includes("console") && seen.includes("server"),
					{
						message: "the socket frames",
					}
				);
				expect(bus.consoleTail(serverId)).toEqual(["old line", "hello"]);
				expect(seen).toContain("console");
				expect(seen).toContain("server");
				const jobs = await ProvisionJob.find({ serverId: server._id }).lean();
				expect(jobs.map((j) => j.action)).toEqual(["hibernate"]);
				expect((await GameServer.findById(serverId).lean())?.desiredState).toBe(
					"hibernated"
				);
				expect(await queue.hasPendingJob(serverId, ["hibernate"])).toBe(true);

				ws.close();
				await waitFor(
					async () =>
						!hub.isConnected(serverId) &&
						(await GameServer.findById(serverId).lean())?.agentConnected ===
							false,
					{ message: "the agent disconnect to persist" }
				);
				const after = await GameServer.findById(serverId).lean();
				expect(after?.agentConnected).toBe(false);
				expect(hub.isConnected(serverId)).toBe(false);
			} finally {
				http.stop(true);
			}
		}
	);

	itMongo(
		"plan change: a failed hibernate cancels the queued final wake",
		async () => {
			const { driver, queue, worker } = makeWorld();
			const server = await createServer({
				pendingPlanId: "blaze",
				planId: "blaze",
				status: "active",
			});
			const serverId = server._id.toString();
			const context = { from: "ember", reason: "plan_change", to: "blaze" };
			await queue.enqueue(serverId, "hibernate", { context, maxAttempts: 1 });
			const wake = await queue.enqueue(serverId, "wake", {
				context: { ...context, final: true },
			});
			driver.failuresLeft = 1;
			await runQueue(worker);
			expect(driver.calls.map((c) => c.action)).toEqual(["hibernate"]);
			const wakeJob = await ProvisionJob.findById(wake._id).lean().exec();
			expect(wakeJob?.status).toBe("canceled");
			expect(wakeJob?.error).toBe("Plan change aborted: hibernate failed");
			const fresh = await GameServer.findById(serverId).lean().exec();
			expect(fresh?.status).toBe("error");
			expect(fresh?.pendingPlanId ?? null).toBeNull();
			expect(fresh?.statusMessage).toStartWith("Plan change failed:");
		}
	);
});
