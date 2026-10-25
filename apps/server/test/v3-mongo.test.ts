import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
} from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import { PlatformLock } from "@alchemy/db/models/platform-lock.model";
import {
	FAILED_JOB_RETENTION_MS,
	ProvisionJob,
} from "@alchemy/db/models/provision-job.model";
import { Schedule } from "@alchemy/db/models/schedule.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";
import type {
	CreateNotificationChannelResponse,
	HealthReadyDto,
	JobDetailDto,
	JobsResponse,
	NotificationChannelsResponse,
} from "@alchemy/shared/api";
import {
	NOTIFICATION_MAX_FAILURES,
	SIGNATURE_HEADER,
	verifyWebhookSignature,
} from "@alchemy/shared/notifications";
import { AGENT_PROTOCOL_VERSION, type Backup } from "@alchemy/shared/protocol";
import type { ScheduleDto } from "@alchemy/shared/schedules";
import mongoose from "mongoose";

import { UsageMeter } from "../src/billing/usage";
import { migrateRconPasswords } from "../src/migrations/rcon-passwords";
import { migrateJobLogs } from "../src/migrations/redact-job-logs";
import {
	NOTIFICATION_MAX_ATTEMPTS,
	Notifier,
} from "../src/notifications/notifier";
import type {
	DriverContext,
	DriverResult,
	ProvisionDriver,
} from "../src/provisioner/drivers/types";
import {
	claimCandidatesQuery,
	JobQueue,
	jobListQuery,
} from "../src/provisioner/queue";
import { ProvisionerWorker } from "../src/provisioner/worker";
import { ServerBus } from "../src/realtime/bus";
import { Scheduler } from "../src/scheduler/scheduler";
import { rotateBackups, type StepDeps } from "../src/scheduler/steps";
import { ownedServersQuery } from "../src/services/access";
import { logActivity } from "../src/services/activity";
import { ServerStore } from "../src/services/server-store";
import { createAgentHooks } from "../src/tunnel/agent-hooks";
import type { TunnelHub } from "../src/tunnel/hub";
import { RpcError } from "../src/tunnel/rpc";
import {
	createGameServer,
	createTestApp,
	createUser,
	type TestUser,
} from "./helpers/app";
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
			ServerMember.deleteMany({}),
			ActivityLog.deleteMany({}),
			Schedule.deleteMany({}),
			ProvisionJob.deleteMany({}),
			UsageRecord.deleteMany({}),
			PlatformLock.deleteMany({}),
			NotificationChannel.deleteMany({}),
			NotificationOutbox.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

/** Stored variables of a lean server (a plain object). */
function varsOf(doc: { variables?: unknown } | null): Record<string, string> {
	return (doc?.variables ?? {}) as Record<string, string>;
}

const toObjectIdForTest = (id: string) => new mongoose.Types.ObjectId(id);

const PUBLIC_HOST = () => Promise.resolve(["93.184.216.34"]);

/** Every `stage` in an explain plan (classic and SBE layouts). */
function planStages(explain: unknown): string[] {
	const stages: string[] = [];
	const visit = (node: unknown) => {
		if (Array.isArray(node)) {
			for (const child of node) {
				visit(child);
			}
			return;
		}
		if (!node || typeof node !== "object") {
			return;
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === "stage" && typeof value === "string") {
				stages.push(value);
			} else if (key !== "rejectedPlans") {
				visit(value);
			}
		}
	};
	visit((explain as { queryPlanner?: unknown }).queryPlanner ?? explain);
	return stages;
}

describe("H8 indexes", () => {
	itMongo("hot queries use an index without an in-memory sort", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		await ProvisionJob.create({ action: "deploy", serverId: server._id });
		const plans = await Promise.all([
			jobListQuery(server._id.toString(), 20).explain("queryPlanner"),
			claimCandidatesQuery([]).explain("queryPlanner"),
			ownedServersQuery(owner.id).explain("queryPlanner"),
		]);
		for (const plan of plans) {
			const stages = planStages(plan);
			expect(stages).toContain("IXSCAN");
			expect(stages).not.toContain("SORT");
		}
	});

	itMongo(
		"syncIndexes builds the new indexes and drops obsolete ones",
		async () => {
			await ProvisionJob.collection.createIndex(
				{ createdAt: 1, runAfter: 1, status: 1 },
				{ name: "createdAt_1_runAfter_1_status_1" }
			);
			await syncIndexes();
			const names = (await ProvisionJob.collection.indexes()).map(
				(i) => i.name
			);
			expect(names).not.toContain("createdAt_1_runAfter_1_status_1");
			expect(names).toContain("status_1_createdAt_1");
			expect(names).toContain("finishedAt_ttl");
			expect(names).toContain("failedExpiresAt_ttl");
			const ttl = (await ProvisionJob.collection.indexes()).find(
				(i) => i.name === "finishedAt_ttl"
			);
			expect(ttl?.expireAfterSeconds).toBe(30 * 24 * 60 * 60);
			for (const collection of ["session", "verification"]) {
				const indexes = await mongoose.connection
					.collection(collection)
					.indexes();
				expect(
					indexes.find((i) => i.name === "expiresAt_ttl")?.expireAfterSeconds
				).toBe(0);
			}
		}
	);
});

describe("H7 job routes", () => {
	itMongo("members see summaries; the log needs settings", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const viewer = await createUser("viewer");
		const admin = await createUser("admin");
		const server = await createGameServer(owner.id);
		await ServerMember.create([
			{
				invitedBy: owner.id,
				permissions: ["console.read"],
				serverId: server._id,
				userId: viewer.id,
			},
			{
				invitedBy: owner.id,
				permissions: ["settings"],
				serverId: server._id,
				userId: admin.id,
			},
		]);
		const job = await ProvisionJob.create({
			action: "deploy",
			error: "boom",
			errorClass: "provider_error",
			finishedAt: new Date(),
			log: "line 1\nline 2 [redacted]\n",
			logTail: "line 2 [redacted]\n",
			serverId: server._id,
			status: "failed",
		});
		const base = `/api/servers/${server._id}/jobs`;
		const asViewer = (await (
			await t.request(viewer, "GET", base)
		).json()) as JobsResponse & { jobs: Record<string, unknown>[] };
		expect(asViewer.jobs).toHaveLength(1);
		expect(asViewer.jobs[0]?.log).toBeUndefined();
		expect(asViewer.jobs[0]?.logTail).toBeUndefined();
		expect(asViewer.jobs[0]?.errorClass).toBe("provider_error");
		expect((await t.request(viewer, "GET", `${base}/${job._id}`)).status).toBe(
			403
		);

		const asAdmin = (await (
			await t.request(admin, "GET", base)
		).json()) as JobsResponse;
		expect(asAdmin.jobs[0]?.logTail).toBe("line 2 [redacted]\n");
		const detail = await t.request(admin, "GET", `${base}/${job._id}`);
		expect(detail.status).toBe(200);
		const body = (await detail.json()) as JobDetailDto;
		expect(body.log).toContain("line 1");
		expect(body.error).toBe("boom");
		expect(
			(await t.request(owner, "GET", `${base}/${server._id}`)).status
		).toBe(404);
	});
});

describe("H1 RCON passwords", () => {
	itMongo(
		"create generates, PATCH rejects weak and regenerates on reset",
		async () => {
			const t = createTestApp();
			const owner = await createUser("owner");
			const created = await t.request(owner, "POST", "/api/servers", {
				gameId: "cs2",
				location: "fsn1",
				name: "Frags",
				planId: "blaze",
				variables: {},
			});
			expect(created.status).toBe(201);
			const { server } = (await created.json()) as { server: { id: string } };
			const stored = await GameServer.findById(server.id).lean();
			const generated = varsOf(stored).CS2_RCONPW;
			expect(generated).toHaveLength(32);

			const weak = await t.request(
				owner,
				"PATCH",
				`/api/servers/${server.id}`,
				{
					variables: { CS2_RCONPW: "changeme" },
				}
			);
			expect(weak.status).toBe(400);

			const reset = await t.request(
				owner,
				"PATCH",
				`/api/servers/${server.id}`,
				{
					variables: { CS2_RCONPW: "" },
				}
			);
			expect(reset.status).toBe(200);
			const after = await GameServer.findById(server.id).lean();
			const regenerated = varsOf(after).CS2_RCONPW;
			expect(regenerated).toHaveLength(32);
			expect(regenerated).not.toBe(generated);
		}
	);

	itMongo("the boot migration fixes existing servers once", async () => {
		const owner = await createUser("owner");
		const weak = await createGameServer(owner.id, {
			gameId: "tf2",
			planId: "ember",
			powerState: "running",
			variables: { SRCDS_RCONPW: "changeme" },
		});
		const strong = await createGameServer(owner.id, {
			gameId: "cs2",
			planId: "blaze",
			variables: { CS2_RCONPW: "a-strong-password-1234" },
		});
		await createGameServer(owner.id);
		const calls: { method: string; params: unknown; serverId: string }[] = [];
		const connected = new Set([weak._id.toString()]);
		const hub = {
			call: (serverId: string, method: string, params: unknown) => {
				calls.push({ method, params, serverId });
				return Promise.resolve({ ok: true });
			},
			isConnected: (serverId: string) => connected.has(serverId),
		} as unknown as Pick<TunnelHub, "call" | "isConnected">;
		const store = new ServerStore(new ServerBus(), { dnsZone: null });
		const deps = { hub, secret: "s".repeat(32), store };
		expect(await migrateRconPasswords(deps)).toEqual({
			applied: 1,
			updated: 1,
		});
		const fixed = await GameServer.findById(weak._id).lean();
		const vars = varsOf(fixed);
		expect(vars.SRCDS_RCONPW).toHaveLength(32);
		expect(fixed?.configApplyPending).toBe(false);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			method: "config.apply",
			params: { restart: true },
		});
		const untouched = await GameServer.findById(strong._id).lean();
		expect(varsOf(untouched).CS2_RCONPW).toBe("a-strong-password-1234");
		// Idempotent.
		expect(await migrateRconPasswords(deps)).toEqual({
			applied: 0,
			updated: 0,
		});
		expect(
			await ActivityLog.countDocuments({
				type: "security.rcon_password_generated",
			})
		).toBe(1);
	});
});

/** The agent refuses `backup.create` at this many backups (any status). */
const AGENT_BACKUP_CAP = 20;

interface FakeAgent {
	backups: Backup[];
	calls: { method: string; params: unknown }[];
}

function stepDeps(agent: FakeAgent): StepDeps {
	const bus = new ServerBus();
	return {
		billing: { canRun: () => true },
		bus,
		hub: {
			call: ((_id: string, method: string, params: unknown) => {
				agent.calls.push({ method, params });
				if (method === "backup.list") {
					return Promise.resolve({ backups: agent.backups });
				}
				if (method === "backup.delete") {
					const { id } = params as { id: string };
					agent.backups = agent.backups.filter((b) => b.id !== id);
					return Promise.resolve({ ok: true });
				}
				if (method === "backup.create") {
					if (agent.backups.length >= AGENT_BACKUP_CAP) {
						return Promise.reject(
							new RpcError("internal", "Backup limit reached (20)")
						);
					}
					const { name, scheduleId } = params as {
						name: string;
						scheduleId?: string;
					};
					const backup: Backup = {
						createdAt: Date.now() + agent.backups.length,
						id: `b${agent.backups.length + 10}`,
						name,
						sizeBytes: 1024,
						status: "ready",
						...(scheduleId ? { scheduleId } : {}),
					};
					agent.backups.push(backup);
					return Promise.resolve(backup);
				}
				return Promise.reject(new RpcError("unsupported", method));
			}) as StepDeps["hub"]["call"],
			hasFeature: () => true,
			isConnected: () => true,
			waitForConnection: () => Promise.resolve(true),
		},
		queue: {} as StepDeps["queue"],
		store: new ServerStore(bus, { dnsZone: null }),
	};
}

describe("H6 schedule creator permissions", () => {
	itMongo(
		"a run whose creator lost permissions is skipped and disabled",
		async () => {
			const owner = await createUser("owner");
			const member = await createUser("member");
			const server = await createGameServer(owner.id);
			await ServerMember.create({
				invitedBy: owner.id,
				permissions: ["schedules"],
				serverId: server._id,
				userId: member.id,
			});
			await Schedule.create({
				cron: "0 4 * * *",
				name: "Op me",
				nextRunAt: new Date(Date.now() - 60_000),
				serverId: server._id,
				steps: [{ command: "op attacker", type: "command" }],
				userId: member.id,
			});
			const agent: FakeAgent = { backups: [], calls: [] };
			const deps = stepDeps(agent);
			const frames: ScheduleDto[] = [];
			deps.bus.subscribe(server._id.toString(), (message) => {
				if (message.type === "schedule") {
					frames.push(message.schedule);
				}
			});
			const scheduler = new Scheduler(deps, { instanceId: "t" });
			expect(await scheduler.tick()).toBe(1);
			await scheduler.drain();
			expect(agent.calls).toHaveLength(0);
			const doc = await Schedule.findOne().lean();
			expect(doc?.enabled).toBe(false);
			expect(doc?.lockedBy).toBeNull();
			expect(doc?.lastRun?.status).toBe("skipped");
			expect(doc?.lastRun?.reason).toBe("creator_lost_permission");
			expect(frames.at(-1)?.lastRun?.reason).toBe("creator_lost_permission");
			expect(frames.at(-1)?.createdBy).toEqual({
				id: member.id,
				name: "member",
			});
			expect(
				await ActivityLog.countDocuments({ type: "schedule.disabled" })
			).toBe(1);
		}
	);

	itMongo("removing a member disables their schedules at once", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const server = await createGameServer(owner.id);
		const membership = await ServerMember.create({
			invitedBy: owner.id,
			permissions: ["schedules", "console.write"],
			serverId: server._id,
			userId: member.id,
		});
		const base = `/api/servers/${server._id}`;
		const created = await t.request(member, "POST", `${base}/schedules`, {
			cron: "0 4 * * *",
			name: "Broadcast",
			steps: [{ command: "say hi", type: "command" }],
			timezone: "UTC",
		});
		expect(created.status).toBe(201);
		const dto = (await created.json()) as ScheduleDto;
		expect(dto.createdBy).toEqual({ id: member.id, name: "member" });

		// Shrinking the grant below the steps' needs disables it too.
		const patched = await t.request(
			owner,
			"PATCH",
			`${base}/members/${membership._id}`,
			{ permissions: ["schedules"] }
		);
		expect(patched.status).toBe(200);
		let doc = await Schedule.findById(dto.id).lean();
		expect(doc?.enabled).toBe(false);
		expect(doc?.nextRunAt).toBeNull();
		// The panel explains why it is off.
		expect(doc?.lastRun?.status).toBe("skipped");
		expect(doc?.lastRun?.reason).toBe("creator_lost_permission");
		expect(
			await ActivityLog.countDocuments({ type: "schedules.disabled_on_revoke" })
		).toBe(1);

		// The owner re-enables it and becomes its creator.
		const reenabled = await t.request(
			owner,
			"PATCH",
			`${base}/schedules/${dto.id}`,
			{ enabled: true }
		);
		expect(reenabled.status).toBe(200);
		doc = await Schedule.findById(dto.id).lean();
		expect(doc?.enabled).toBe(true);
		expect(doc?.userId).toBe(owner.id);

		const list = (await (
			await t.request(owner, "GET", `${base}/schedules`)
		).json()) as { schedules: ScheduleDto[] };
		expect(list.schedules[0]?.createdBy).toEqual({
			id: owner.id,
			name: "owner",
		});
	});
});

describe("H9 backup rotation and disk events", () => {
	itMongo("keepLast deletes only this schedule's oldest backups", async () => {
		const agent: FakeAgent = {
			backups: [
				{
					createdAt: 1,
					id: "a",
					name: "a",
					scheduleId: "s1",
					sizeBytes: 1,
					status: "ready",
				},
				{
					createdAt: 2,
					id: "b",
					name: "b",
					scheduleId: "s1",
					sizeBytes: 1,
					status: "ready",
				},
				{
					createdAt: 3,
					id: "c",
					name: "c",
					scheduleId: "s1",
					sizeBytes: 1,
					status: "ready",
				},
				{
					createdAt: 0,
					id: "manual",
					name: "m",
					sizeBytes: 1,
					status: "ready",
				},
				{
					createdAt: 0,
					id: "other",
					name: "o",
					scheduleId: "s2",
					sizeBytes: 1,
					status: "ready",
				},
			],
			calls: [],
		};
		const removed = await rotateBackups(stepDeps(agent), "srv", "s1", 2);
		expect(removed).toBe(1);
		expect(agent.backups.map((b) => b.id).sort()).toEqual([
			"b",
			"c",
			"manual",
			"other",
		]);
	});

	itMongo("a scheduled backup step tags and rotates", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const schedule = await Schedule.create({
			cron: "0 4 * * *",
			name: "Nightly",
			nextRunAt: new Date(Date.now() - 60_000),
			serverId: server._id,
			steps: [{ keepLast: 1, nameTemplate: "nightly", type: "backup" }],
			userId: owner.id,
		});
		const scheduleId = schedule._id.toString();
		const agent: FakeAgent = {
			backups: [
				{
					createdAt: 1,
					id: "old",
					name: "old",
					scheduleId,
					sizeBytes: 1,
					status: "ready",
				},
			],
			calls: [],
		};
		const scheduler = new Scheduler(stepDeps(agent), { instanceId: "t" });
		expect(await scheduler.tick()).toBe(1);
		await scheduler.drain();
		const create = agent.calls.find((c) => c.method === "backup.create");
		expect(create?.params).toMatchObject({ scheduleId });
		expect(agent.backups.map((b) => b.id)).not.toContain("old");
		expect(agent.backups).toHaveLength(1);
		const doc = await Schedule.findById(schedule._id).lean();
		expect(doc?.lastRun?.status).toBe("succeeded");
		expect(doc?.lastRun?.log).toContain("removed 1 older backup");
	});

	const readyBackups = (
		count: number,
		scheduleId: string | undefined,
		prefix: string
	): Backup[] =>
		Array.from({ length: count }, (_, i) => ({
			createdAt: i + 1,
			id: `${prefix}${i}`,
			name: `${prefix}${i}`,
			sizeBytes: 1,
			status: "ready" as const,
			...(scheduleId ? { scheduleId } : {}),
		}));

	async function nightly(keepLast: number) {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const schedule = await Schedule.create({
			cron: "0 4 * * *",
			name: "Nightly",
			nextRunAt: new Date(Date.now() - 60_000),
			serverId: server._id,
			steps: [{ keepLast, nameTemplate: "nightly", type: "backup" }],
			userId: owner.id,
		});
		return schedule;
	}

	itMongo(
		"day 21: a full agent with keepLast=20 makes room before creating",
		async () => {
			const schedule = await nightly(20);
			const scheduleId = schedule._id.toString();
			const agent: FakeAgent = {
				backups: readyBackups(AGENT_BACKUP_CAP, scheduleId, "own"),
				calls: [],
			};
			const scheduler = new Scheduler(stepDeps(agent), { instanceId: "t" });
			expect(await scheduler.tick()).toBe(1);
			await scheduler.drain();
			const methods = agent.calls.map((c) => c.method);
			expect(methods.indexOf("backup.delete")).toBeLessThan(
				methods.indexOf("backup.create")
			);
			const ids = agent.backups.map((b) => b.id);
			// Only the oldest own backup made room.
			expect(ids).not.toContain("own0");
			expect(ids).toContain("own1");
			expect(agent.backups).toHaveLength(AGENT_BACKUP_CAP);
			const doc = await Schedule.findById(schedule._id).lean();
			expect(doc?.lastRun?.status).toBe("succeeded");
		}
	);

	itMongo("manual backups filling the cap are never rotated", async () => {
		const schedule = await nightly(15);
		const scheduleId = schedule._id.toString();
		const agent: FakeAgent = {
			backups: [
				...readyBackups(15, scheduleId, "own"),
				...readyBackups(5, undefined, "manual"),
			],
			calls: [],
		};
		const scheduler = new Scheduler(stepDeps(agent), { instanceId: "t" });
		expect(await scheduler.tick()).toBe(1);
		await scheduler.drain();
		const ids = agent.backups.map((b) => b.id);
		for (let i = 0; i < 5; i += 1) {
			expect(ids).toContain(`manual${i}`);
		}
		expect(
			agent.backups.filter((b) => b.scheduleId === scheduleId)
		).toHaveLength(15);
		const doc = await Schedule.findById(schedule._id).lean();
		expect(doc?.lastRun?.status).toBe("succeeded");
	});

	itMongo("disk events log activity and publish a disk frame", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const bus = new ServerBus();
		const store = new ServerStore(bus, { dnsZone: null });
		let feature = true;
		const hooks = createAgentHooks({
			bus,
			getHub: () => ({ hasFeature: () => feature }) as unknown as TunnelHub,
			queue: {} as never,
			store,
		});
		const frames: unknown[] = [];
		bus.subscribe(serverId, (message) => {
			if (message.type === "disk") {
				frames.push(message);
			}
		});
		await hooks.onEvent(serverId, { event: "disk", level: 95, usedPct: 95.4 });
		await hooks.onEvent(serverId, { event: "disk", level: 95, usedPct: 95.6 });
		await hooks.onEvent(serverId, { event: "disk", level: null, usedPct: 80 });
		expect(frames).toHaveLength(3);
		expect(bus.getDisk(serverId)?.level).toBeNull();
		expect(await ActivityLog.countDocuments({ type: "server.disk_low" })).toBe(
			1
		);
		expect(await ActivityLog.countDocuments({ type: "server.disk_ok" })).toBe(
			1
		);
		// Agents without "disk-events" are ignored.
		feature = false;
		await hooks.onEvent(serverId, { event: "disk", level: 98, usedPct: 99 });
		expect(frames).toHaveLength(3);
	});

	itMongo("an agent hello resets the cached disk state", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const bus = new ServerBus();
		const store = new ServerStore(bus, { dnsZone: null });
		const hooks = createAgentHooks({
			bus,
			getHub: () => ({ hasFeature: () => true }) as unknown as TunnelHub,
			queue: {} as never,
			store,
		});
		const frames: { level: number | null }[] = [];
		bus.subscribe(serverId, (message) => {
			if (message.type === "disk") {
				frames.push(message);
			}
		});
		await hooks.onEvent(serverId, { event: "disk", level: 98, usedPct: 98.5 });
		expect(bus.getDisk(serverId)?.level).toBe(98);
		// Hibernate/wake or a Volume grow: the new agent says hello below every
		// threshold and never sends a disk event.
		await hooks.onHello(
			serverId,
			{
				agentVersion: "test",
				features: ["disk-events"],
				hostname: "game",
				protocolVersion: AGENT_PROTOCOL_VERSION,
				publicIpv4: null,
				publicIpv6: null,
				serverId,
				state: "running",
				type: "hello",
			},
			{ features: ["disk-events"], usedNextToken: false }
		);
		expect(bus.getDisk(serverId)).toBeNull();
		// Open sockets are told the banner is gone.
		expect(frames.map((f) => f.level)).toEqual([98, null]);
		// A raised level re-announced after welcome is cached and logged again.
		await hooks.onEvent(serverId, { event: "disk", level: 98, usedPct: 98.5 });
		expect(bus.getDisk(serverId)?.level).toBe(98);
		expect(await ActivityLog.countDocuments({ type: "server.disk_low" })).toBe(
			2
		);
		// A second clear with nothing raised publishes nothing.
		bus.clearDisk(serverId);
		bus.clearDisk(serverId);
		expect(frames.map((f) => f.level)).toEqual([98, null, 98, null]);
	});
});

describe("H11 usage metering", () => {
	const fakePolar = (events: { externalId: string }[]) =>
		({
			events: {
				ingest: (args: { events: { externalId: string }[] }) => {
					events.push(...args.events);
					return Promise.resolve();
				},
			},
		}) as never;

	itMongo("two meters in parallel bill each minute exactly once", async () => {
		const owner = await createUser("owner");
		await createGameServer(owner.id, { billing: { mode: "usage" } });
		const start = Date.UTC(2030, 0, 1, 10, 0, 0);
		const events: { externalId: string }[] = [];
		const a = new UsageMeter(fakePolar(events), start, "meter-a");
		const b = new UsageMeter(fakePolar(events), start, "meter-b");
		const now = new Date(start + 5 * 60_000);
		await Promise.all([a.tick(now), b.tick(now)]);
		const records = await UsageRecord.find().lean();
		expect(records.reduce((sum, r) => sum + r.minutesRunning, 0)).toBe(5);
		const later = new Date(start + 10 * 60_000);
		await Promise.all([a.tick(later), b.tick(later)]);
		const after = await UsageRecord.find().lean();
		expect(after.reduce((sum, r) => sum + r.minutesRunning, 0)).toBe(10);
		// Every ingested segment is distinct (no double report).
		expect(new Set(events.map((e) => e.externalId)).size).toBe(events.length);
	});

	itMongo("a restart gap is billed from meteredThrough", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, {
			billing: { mode: "usage" },
		});
		const start = Date.UTC(2030, 0, 1, 10, 0, 0);
		const events: { externalId: string }[] = [];
		await new UsageMeter(fakePolar(events), start).tick(
			new Date(start + 5 * 60_000)
		);
		// The API was down for 40 minutes; a new process starts "now".
		const restartedAt = start + 45 * 60_000;
		const fresh = new UsageMeter(fakePolar(events), restartedAt);
		await fresh.tick(new Date(restartedAt + 5 * 60_000));
		const records = await UsageRecord.find({ serverId: server._id }).lean();
		expect(records.reduce((sum, r) => sum + r.minutesRunning, 0)).toBe(50);
		const stored = await GameServer.findById(server._id).lean();
		expect(stored?.billing.meteredThrough?.getTime()).toBe(
			restartedAt + 5 * 60_000
		);
	});

	const minutesOf = async (serverId: mongoose.Types.ObjectId) => {
		const records = await UsageRecord.find({ serverId }).lean();
		return {
			hibernated: records.reduce((sum, r) => sum + r.minutesHibernated, 0),
			running: records.reduce((sum, r) => sum + r.minutesRunning, 0),
		};
	};

	itMongo("boot settles the outage at the state held during it", async () => {
		const start = Date.UTC(2030, 0, 1, 10, 0, 0);
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, {
			billing: { meteredThrough: new Date(start), mode: "usage" },
			status: "hibernated",
		});
		// The API was down for 6 h; it boots, then a player wakes the server.
		const bootAt = start + 6 * 60 * 60_000;
		const meter = new UsageMeter(fakePolar([]), bootAt);
		await meter.settle(new Date(bootAt));
		await GameServer.updateOne(
			{ _id: server._id },
			{ $set: { status: "waking" } }
		);
		await meter.tick(new Date(bootAt + 4 * 60_000));
		expect(await minutesOf(server._id)).toEqual({
			hibernated: 360,
			running: 4,
		});
	});

	itMongo("a failed bucket write is replayed, exactly once", async () => {
		const start = Date.UTC(2030, 0, 1, 10, 0, 0);
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, {
			billing: { meteredThrough: new Date(start), mode: "usage" },
		});
		const meter = new UsageMeter(fakePolar([]), start);
		const original = UsageRecord.bulkWrite.bind(UsageRecord);
		UsageRecord.bulkWrite = (() =>
			Promise.reject(new Error("primary stepped down"))) as never;
		try {
			await expect(meter.tick(new Date(start + 30 * 60_000))).rejects.toThrow(
				"stepped down"
			);
		} finally {
			UsageRecord.bulkWrite = original;
		}
		const pending = await GameServer.findById(server._id).lean();
		expect(pending?.billing.pendingMeter?.minutes).toBe(30);
		await meter.tick(new Date(start + 35 * 60_000));
		expect((await minutesOf(server._id)).running).toBe(35);
		const after = await GameServer.findById(server._id).lean();
		expect(after?.billing.pendingMeter ?? null).toBeNull();
	});

	itMongo(
		"replaying an advance already in the buckets adds nothing",
		async () => {
			const start = Date.UTC(2030, 0, 1, 10, 0, 0);
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id, {
				billing: { meteredThrough: new Date(start), mode: "usage" },
			});
			const meter = new UsageMeter(fakePolar([]), start);
			// The buckets are written, then the process dies before the journal
			// entry is cleared.
			const original = GameServer.bulkWrite.bind(GameServer);
			GameServer.bulkWrite = (() =>
				Promise.reject(new Error("killed"))) as never;
			try {
				await expect(meter.tick(new Date(start + 90 * 60_000))).rejects.toThrow(
					"killed"
				);
			} finally {
				GameServer.bulkWrite = original;
			}
			expect((await minutesOf(server._id)).running).toBe(90);
			await meter.tick(new Date(start + 95 * 60_000));
			expect((await minutesOf(server._id)).running).toBe(95);
			const after = await GameServer.findById(server._id).lean();
			expect(after?.billing.pendingMeter ?? null).toBeNull();
		}
	);

	itMongo("reporting waits for another instance's lease", async () => {
		const owner = await createUser("owner");
		await createGameServer(owner.id, { billing: { mode: "usage" } });
		const start = Date.UTC(2030, 0, 1, 10, 0, 0);
		await PlatformLock.create({
			_id: "usage",
			lockedBy: "someone-else",
			lockedUntil: new Date(start + 60 * 60_000),
		});
		const events: { externalId: string }[] = [];
		const meter = new UsageMeter(fakePolar(events), start, "me");
		expect(await meter.tick(new Date(start + 5 * 60_000))).toBe(0);
		expect(events).toHaveLength(0);
		// Minutes are still metered; they are reported once the lease is free.
		expect((await UsageRecord.findOne().lean())?.minutesRunning).toBe(5);
		await PlatformLock.updateOne(
			{ _id: "usage" },
			{ $set: { lockedUntil: new Date(start) } }
		);
		expect(await meter.tick(new Date(start + 6 * 60_000))).toBe(1);
	});
});

describe("H12 health", () => {
	itMongo("live, ready and the 503 cases", async () => {
		const t = createTestApp();
		const live = await t.app.request("/health/live");
		expect(await live.json()).toEqual({ ok: true });
		const ready = await t.app.request("/health/ready");
		expect(ready.status).toBe(200);
		const body = (await ready.json()) as HealthReadyDto;
		expect(body.mongo.ok).toBe(true);
		expect(body.draining).toBe(false);
		expect(body.state).toEqual({ kind: "local", lastBackupAt: null });

		await ProvisionJob.create({
			action: "deploy",
			createdAt: new Date(Date.now() - 120_000),
			serverId: new mongoose.Types.ObjectId(),
		});
		t.deps.runtime = {
			draining: false,
			loops: {
				provisioner: {
					intervalMs: 2000,
					lastTickAt: new Date(Date.now() - 60_000),
				},
			},
			startedAt: new Date(Date.now() - 3_600_000),
		};
		const stale = await t.app.request("/health/ready");
		expect(stale.status).toBe(503);
		const staleBody = (await stale.json()) as HealthReadyDto;
		expect(staleBody.provisioner.queued).toBe(1);
		expect(staleBody.provisioner.oldestQueuedAgeSec).toBeGreaterThanOrEqual(
			119
		);

		t.deps.runtime = {
			draining: true,
			loops: {},
			startedAt: new Date(),
		};
		const draining = await t.app.request("/health/ready");
		expect(draining.status).toBe(503);
		expect(((await draining.json()) as HealthReadyDto).draining).toBe(true);
	});
});

describe("F1 notifications", () => {
	function setup(fetchImpl: typeof fetch) {
		const notifier = new Notifier({
			email: null,
			fetch: fetchImpl,
			resolveHost: PUBLIC_HOST,
			secret: "s".repeat(32),
			webUrl: "https://app.test",
			workerId: "test",
		});
		return { notifier, t: createTestApp({ notifier }) };
	}

	async function addChannel(
		t: ReturnType<typeof createTestApp>,
		user: TestUser,
		serverId: string,
		body: Record<string, unknown>
	) {
		return await t.request(
			user,
			"POST",
			`/api/servers/${serverId}/notifications`,
			body
		);
	}

	itMongo("CRUD keeps targets secret and validates destinations", async () => {
		const { t } = setup(fetch);
		const owner = await createUser("owner");
		const viewer = await createUser("viewer");
		const server = await createGameServer(owner.id);
		await ServerMember.create({
			invitedBy: owner.id,
			permissions: ["console.read"],
			serverId: server._id,
			userId: viewer.id,
		});
		const serverId = server._id.toString();
		const created = await addChannel(t, owner, serverId, {
			events: ["server.crashed", "server.crashed", "disk.low"],
			kind: "webhook",
			name: "Ops",
			target: "https://hooks.example.com/secret-path?token=abc",
		});
		expect(created.status).toBe(201);
		const body = (await created.json()) as CreateNotificationChannelResponse;
		expect(body.signingSecret).toStartWith("whsec_");
		expect(body.channel.events).toEqual(["server.crashed", "disk.low"]);
		expect(body.channel.targetPreview).toBe("https://hooks.example.com/••••");
		const stored = await NotificationChannel.findById(body.channel.id).lean();
		expect(stored?.target).not.toContain("hooks.example.com");
		expect(stored?.secret).not.toContain("whsec_");

		const listed = (await (
			await t.request(owner, "GET", `/api/servers/${serverId}/notifications`)
		).json()) as NotificationChannelsResponse;
		expect(JSON.stringify(listed)).not.toContain("secret-path");
		expect(listed.channels).toHaveLength(1);

		expect(
			(await t.request(viewer, "GET", `/api/servers/${serverId}/notifications`))
				.status
		).toBe(403);
		const privateTarget = await addChannel(t, owner, serverId, {
			events: ["server.crashed"],
			kind: "webhook",
			target: "https://10.0.0.1/hook",
		});
		expect(privateTarget.status).toBe(400);
		// v6: Slack is deliverable, but only to a Slack incoming-webhook URL.
		const slack = await addChannel(t, owner, serverId, {
			events: ["server.crashed"],
			kind: "slack",
			target: "https://hooks.example.com/services/T/B/C",
		});
		expect(slack.status).toBe(400);

		const patched = await t.request(
			owner,
			"PATCH",
			`/api/servers/${serverId}/notifications/${body.channel.id}`,
			{ target: "not a url" }
		);
		expect(patched.status).toBe(400);
		const removed = await t.request(
			owner,
			"DELETE",
			`/api/servers/${serverId}/notifications/${body.channel.id}`
		);
		expect(removed.status).toBe(200);
		expect(await NotificationChannel.countDocuments()).toBe(0);
	});

	itMongo("activity is delivered, signed, to subscribed channels", async () => {
		const deliveries: { body: string; headers: Headers; url: string }[] = [];
		const { notifier, t } = setup(((url: string, init: RequestInit) => {
			deliveries.push({
				body: String(init.body),
				headers: new Headers(init.headers),
				url,
			});
			return Promise.resolve(new Response(null, { status: 204 }));
		}) as unknown as typeof fetch);
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, { name: "Crashy" });
		const serverId = server._id.toString();
		const webhook = (await (
			await addChannel(t, owner, serverId, {
				events: ["server.crashed", "server.crash_loop"],
				kind: "webhook",
				target: "https://hooks.example.com/a",
			})
		).json()) as CreateNotificationChannelResponse;
		await addChannel(t, owner, serverId, {
			events: ["disk.low"],
			kind: "discord",
			target: "https://discord.com/api/webhooks/123/abc_DEF",
		});
		notifier.start();
		try {
			for (let i = 0; i < 4; i += 1) {
				await logActivity({
					message: "Game crashed: exit 1",
					serverId,
					type: "power.crashed",
				});
			}
			// 4 crashes + 1 crash loop queued for the webhook channel.
			await waitFor(
				async () => (await NotificationOutbox.countDocuments()) >= 5,
				{ message: "outbox entries" }
			);
			await notifier.settle();
			await notifier.deliverDue();
		} finally {
			await notifier.stop();
		}
		// 4 crashes + 1 crash loop, all to the webhook; nothing to Discord.
		expect(deliveries).toHaveLength(5);
		expect(
			deliveries.every((d) => d.url === "https://hooks.example.com/a")
		).toBe(true);
		const events = deliveries.map((d) => JSON.parse(d.body).event);
		expect(events.filter((e) => e === "server.crash_loop")).toHaveLength(1);
		const [first] = deliveries;
		expect(JSON.parse(first?.body ?? "{}").server).toEqual({
			id: serverId,
			name: "Crashy",
		});
		expect(
			await verifyWebhookSignature({
				body: first?.body ?? "",
				header: first?.headers.get(SIGNATURE_HEADER) ?? "",
				secret: webhook.signingSecret ?? "",
			})
		).toBe(true);
		expect(await NotificationOutbox.countDocuments({ status: "sent" })).toBe(5);
		const channel = await NotificationChannel.findById(
			webhook.channel.id
		).lean();
		expect(channel?.lastDeliveredAt).toBeInstanceOf(Date);
	});

	itMongo("a failing channel is disabled after repeated failures", async () => {
		const { notifier, t } = setup((() =>
			Promise.resolve(
				new Response("gone", { status: 410 })
			)) as unknown as typeof fetch);
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const created = (await (
			await addChannel(t, owner, serverId, {
				events: ["backup.failed"],
				kind: "webhook",
				target: "https://hooks.example.com/dead",
			})
		).json()) as CreateNotificationChannelResponse;
		for (let i = 0; i < NOTIFICATION_MAX_FAILURES + 2; i += 1) {
			await notifier.emit(serverId, {
				data: {},
				event: "backup.failed",
				message: "Backup failed",
			});
		}
		await notifier.settle();
		// One failed attempt per channel per pass (a failing destination never
		// takes a whole pass).
		for (let i = 0; i < NOTIFICATION_MAX_FAILURES; i += 1) {
			await notifier.deliverDue();
		}
		const channel = await NotificationChannel.findById(
			created.channel.id
		).lean();
		expect(channel?.enabled).toBe(false);
		expect(channel?.disabledReason).toBe("too_many_failures");
		// The response body is not echoed.
		expect(channel?.lastError).toBe("HTTP 410");
		expect(await NotificationOutbox.countDocuments({ status: "pending" })).toBe(
			0
		);
		// Nothing more is queued for a disabled channel.
		expect(
			await notifier.emit(serverId, {
				data: {},
				event: "backup.failed",
				message: "Backup failed",
			})
		).toBe(0);
		// Re-enabling resets the failure count.
		const reenabled = await t.request(
			owner,
			"PATCH",
			`/api/servers/${serverId}/notifications/${created.channel.id}`,
			{ enabled: true }
		);
		expect(reenabled.status).toBe(200);
		const after = await NotificationChannel.findById(created.channel.id).lean();
		expect(after?.failCount).toBe(0);
		expect(after?.disabledReason).toBeNull();
	});

	itMongo(
		"rate limits back off, count as attempts, but not failures",
		async () => {
			const { notifier, t } = setup((() =>
				Promise.resolve(
					new Response(null, { headers: { "retry-after": "0" }, status: 429 })
				)) as unknown as typeof fetch);
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id);
			const serverId = server._id.toString();
			const created = (await (
				await addChannel(t, owner, serverId, {
					events: ["backup.failed"],
					kind: "webhook",
					target: "https://hooks.example.com/slow",
				})
			).json()) as CreateNotificationChannelResponse;
			const before = Date.now();
			await notifier.emit(serverId, {
				data: {},
				event: "backup.failed",
				message: "Backup failed",
			});
			await notifier.settle();
			await notifier.deliverDue();
			let entry = await NotificationOutbox.findOne().lean();
			expect(entry?.status).toBe("pending");
			// `Retry-After: 0` never retries sooner than the 30 s floor.
			expect(entry?.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
				before + 30_000
			);
			for (let i = 1; i < NOTIFICATION_MAX_ATTEMPTS; i += 1) {
				await NotificationOutbox.updateOne(
					{},
					{ $set: { nextAttemptAt: new Date(Date.now() - 1000) } }
				);
				await notifier.deliverDue();
			}
			entry = await NotificationOutbox.findOne().lean();
			expect(entry?.attempts).toBe(NOTIFICATION_MAX_ATTEMPTS);
			expect(entry?.status).toBe("failed");
			const channel = await NotificationChannel.findById(
				created.channel.id
			).lean();
			expect(channel?.failCount).toBe(0);
			expect(channel?.enabled).toBe(true);
		}
	);

	itMongo(
		"a removed or demoted member's channels stop; others are untouched",
		async () => {
			const { notifier, t } = setup((() =>
				Promise.resolve(
					new Response(null, { status: 204 })
				)) as unknown as typeof fetch);
			const owner = await createUser("owner");
			const keeper = await createUser("keeper");
			const leaver = await createUser("leaver");
			const demoted = await createUser("demoted");
			const server = await createGameServer(owner.id);
			const serverId = server._id.toString();
			const memberships = new Map<string, string>();
			for (const user of [keeper, leaver, demoted]) {
				const row = await ServerMember.create({
					invitedBy: owner.id,
					permissions: ["settings", "console.read"],
					serverId: server._id,
					userId: user.id,
				});
				memberships.set(user.id, row._id.toString());
			}
			const channelOf = async (user: TestUser) =>
				(
					(await (
						await addChannel(t, user, serverId, {
							events: ["server.crashed"],
							kind: "webhook",
							target: `https://hooks.example.com/${user.name}`,
						})
					).json()) as CreateNotificationChannelResponse
				).channel.id;
			const ownerChannel = await channelOf(owner);
			const keeperChannel = await channelOf(keeper);
			const leaverChannel = await channelOf(leaver);
			const demotedChannel = await channelOf(demoted);
			await NotificationOutbox.create({
				channelId: toObjectIdForTest(leaverChannel),
				payload: { id: "queued" } as never,
				serverId: server._id,
			});
			const base = `/api/servers/${serverId}/members`;
			// Keeping `settings` keeps the channel.
			expect(
				(
					await t.request(
						owner,
						"PATCH",
						`${base}/${memberships.get(keeper.id)}`,
						{ permissions: ["settings"] }
					)
				).status
			).toBe(200);
			expect(
				(
					await t.request(
						owner,
						"PATCH",
						`${base}/${memberships.get(demoted.id)}`,
						{ permissions: ["console.read"] }
					)
				).status
			).toBe(200);
			expect(
				(
					await t.request(
						owner,
						"DELETE",
						`${base}/${memberships.get(leaver.id)}`
					)
				).status
			).toBe(200);
			const state = async (id: string) =>
				await NotificationChannel.findById(id).lean();
			expect((await state(ownerChannel))?.enabled).toBe(true);
			expect((await state(keeperChannel))?.enabled).toBe(true);
			for (const id of [leaverChannel, demotedChannel]) {
				const channel = await state(id);
				expect(channel?.enabled).toBe(false);
				expect(channel?.disabledReason).toBe("creator_lost_permission");
			}
			expect(
				await NotificationOutbox.countDocuments({
					channelId: toObjectIdForTest(leaverChannel),
					status: "pending",
				})
			).toBe(0);
			expect(
				await ActivityLog.countDocuments({
					type: "notifications.disabled_on_revoke",
				})
			).toBe(2);
			// Events now reach only the owner's and the keeper's channels.
			expect(
				await notifier.emit(serverId, {
					data: {},
					event: "server.crashed",
					message: "crash",
				})
			).toBe(2);
			// The DTO reports the new reason only when the contract knows it.
			const list = (await (
				await t.request(owner, "GET", `/api/servers/${serverId}/notifications`)
			).json()) as NotificationChannelsResponse;
			const listed = list.channels.find((c) => c.id === leaverChannel);
			expect(listed?.enabled).toBe(false);
			// The owner turning it back on adopts it.
			expect(
				(
					await t.request(
						owner,
						"PATCH",
						`/api/servers/${serverId}/notifications/${leaverChannel}`,
						{ enabled: true }
					)
				).status
			).toBe(200);
			const adopted = await state(leaverChannel);
			expect(adopted?.enabled).toBe(true);
			expect(adopted?.disabledReason).toBeNull();
			expect(adopted?.createdBy).toBe(owner.id);
		}
	);

	itMongo("the test route delivers right away and reports errors", async () => {
		let status = 204;
		const { t } = setup((() =>
			Promise.resolve(
				new Response(null, { status })
			)) as unknown as typeof fetch);
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const created = (await (
			await addChannel(t, owner, serverId, {
				events: ["server.woke"],
				kind: "discord",
				target: "https://discord.com/api/webhooks/1/x",
			})
		).json()) as CreateNotificationChannelResponse;
		const path = `/api/servers/${serverId}/notifications/${created.channel.id}/test`;
		expect(await (await t.request(owner, "POST", path)).json()).toEqual({
			error: null,
			ok: true,
		});
		status = 401;
		expect(await (await t.request(owner, "POST", path)).json()).toEqual({
			error: "HTTP 401",
			ok: false,
		});
	});
});

describe("H7/H12 provisioner worker", () => {
	const hcloudToken = "hcloud-token-0123456789abcdefghij";

	function makeWorker(
		run: (ctx: DriverContext) => Promise<DriverResult>
	): ProvisionerWorker {
		const bus = new ServerBus();
		const store = new ServerStore(bus, { dnsZone: null });
		const hub = {
			call: () => Promise.reject(new RpcError("agent_offline", "offline")),
			disconnect: () => undefined,
			isConnected: () => false,
			waitForConnection: () => Promise.resolve(true),
		} as unknown as TunnelHub;
		const driver: ProvisionDriver = { name: "local", run };
		return new ProvisionerWorker({
			bus,
			driver,
			hub,
			queue: new JobQueue(),
			secrets: [hcloudToken],
			store,
		});
	}

	itMongo("job logs, errors and tails never contain secrets", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, { status: "queued" });
		let agentToken = "";
		const worker = makeWorker((ctx) => {
			({ agentToken } = ctx);
			ctx.log(`HCLOUD_TOKEN=${hcloudToken} GS_AGENT_TOKEN=${agentToken}`);
			return Promise.reject(
				new Error(`Hetzner API error (500) for token ${hcloudToken}`)
			);
		});
		await ProvisionJob.create({
			action: "deploy",
			maxAttempts: 1,
			serverId: server._id,
		});
		expect(await worker.tick()).toBe(1);
		await worker.settle();
		const job = await ProvisionJob.findOne().lean();
		const text = JSON.stringify(job);
		expect(text).not.toContain(hcloudToken);
		expect(agentToken.length).toBeGreaterThan(10);
		expect(text).not.toContain(agentToken);
		expect(job?.status).toBe("failed");
		expect(job?.errorClass).toBe("provider_error");
		expect(job?.logTail).toContain("[redacted]");
		expect(job?.failedExpiresAt).toBeInstanceOf(Date);
		const activity = await ActivityLog.find().lean();
		expect(JSON.stringify(activity)).not.toContain(hcloudToken);
		const fresh = await GameServer.findById(server._id).lean();
		expect(fresh?.statusMessage ?? "").not.toContain(hcloudToken);
	});

	itMongo(
		"drain stops claiming, then aborts and requeues late jobs",
		async () => {
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id, { status: "queued" });
			const second = await createGameServer(owner.id, { status: "queued" });
			const worker = makeWorker(
				(ctx) =>
					new Promise((_resolve, reject) => {
						ctx.signal.addEventListener("abort", () =>
							reject(new Error("aborted"))
						);
					})
			);
			await ProvisionJob.create({ action: "deploy", serverId: server._id });
			expect(await worker.tick()).toBe(1);
			await ProvisionJob.create({ action: "deploy", serverId: second._id });
			const drained = worker.drain(100);
			expect(worker.isDraining).toBe(true);
			expect(await worker.tick()).toBe(0);
			expect(await drained).toEqual({ aborted: 1 });
			const jobs = await ProvisionJob.find().sort({ createdAt: 1 }).lean();
			expect(jobs.map((j) => j.status)).toEqual(["queued", "queued"]);
			// The interrupted attempt is not counted.
			expect(jobs[0]?.attempts).toBe(0);
		}
	);
});

describe("H12 drain heartbeats and lock ownership", () => {
	function blockingWorker() {
		let release: (() => void) | null = null;
		const bus = new ServerBus();
		const worker = new ProvisionerWorker({
			bus,
			driver: {
				name: "local",
				run: (ctx) =>
					new Promise<DriverResult>((resolve, reject) => {
						release = () => resolve({});
						ctx.signal.addEventListener("abort", () =>
							reject(new Error("aborted"))
						);
					}),
			},
			hub: {
				call: () => Promise.reject(new RpcError("agent_offline", "offline")),
				disconnect: () => undefined,
				isConnected: () => false,
				waitForConnection: () => Promise.resolve(true),
			} as unknown as TunnelHub,
			queue: new JobQueue(),
			store: new ServerStore(bus, { dnsZone: null }),
		});
		return { release: () => release?.(), worker };
	}

	itMongo("a draining worker keeps heartbeating its running jobs", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, { status: "queued" });
		const { release, worker } = blockingWorker();
		await ProvisionJob.create({ action: "deploy", serverId: server._id });
		expect(await worker.tick()).toBe(1);
		const drained = worker.drain(60_000);
		const later = Date.now() + 31_000;
		setSystemTime(new Date(later));
		try {
			// Claims nothing, but still refreshes the lock.
			expect(await worker.tick()).toBe(0);
		} finally {
			setSystemTime();
		}
		const job = await ProvisionJob.findOne().lean();
		expect(job?.status).toBe("running");
		expect(job?.lockedAt?.getTime()).toBeGreaterThanOrEqual(later);
		release();
		expect(await drained).toEqual({ aborted: 0 });
	});

	itMongo(
		"a worker that lost its lock leaves the new owner's job alone",
		async () => {
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id, { status: "queued" });
			const { release, worker } = blockingWorker();
			await ProvisionJob.create({ action: "deploy", serverId: server._id });
			expect(await worker.tick()).toBe(1);
			// Another instance requeued and re-claimed it meanwhile.
			await ProvisionJob.updateOne(
				{},
				{ $set: { lockedBy: "other-instance", log: "theirs\n" } }
			);
			release();
			await worker.settle();
			const job = await ProvisionJob.findOne().lean();
			expect(job?.status).toBe("running");
			expect(job?.lockedBy).toBe("other-instance");
			expect(job?.log).toBe("theirs\n");
			await worker.stop();
		}
	);
});

describe("H7 pre-v3 job log migration", () => {
	itMongo("redacts stored logs, sets the tail and the retention", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const hcloud = "hcloud-token-0123456789abcdefghij";
		const agentToken = "agent-token-abcdefghijklmnopqrstuvwxyz0123456";
		const finishedAt = new Date("2026-09-01T10:00:00Z");
		const legacy = await ProvisionJob.create({
			action: "deploy",
			error: `Hetzner API error for ${hcloud}`,
			finishedAt,
			log: `step 1\nHCLOUD_TOKEN=${hcloud}\nGS_AGENT_TOKEN=${agentToken}\ndone\n`,
			serverId: server._id,
			status: "failed",
		});
		// logTail defaults to ""; a running job is left to its worker.
		await ProvisionJob.create({
			action: "deploy",
			log: `HCLOUD_TOKEN=${hcloud}\n`,
			serverId: server._id,
			status: "running",
		});
		const result = await migrateJobLogs({ secrets: [hcloud] });
		expect(result).toEqual({ redacted: 1, retention: 1 });
		const job = await ProvisionJob.findById(legacy._id).lean();
		const text = JSON.stringify(job);
		expect(text).not.toContain(hcloud);
		expect(text).not.toContain(agentToken);
		expect(job?.log).toContain("GS_AGENT_TOKEN=[redacted]");
		expect(job?.logTail).toContain("[redacted]");
		expect(job?.error).toBe("Hetzner API error for [redacted]");
		expect(job?.failedExpiresAt?.getTime()).toBe(
			finishedAt.getTime() + FAILED_JOB_RETENTION_MS
		);
		// Served redacted through the v3 route.
		const t = createTestApp();
		const detail = await t.request(
			owner,
			"GET",
			`/api/servers/${server._id}/jobs/${legacy._id}`
		);
		expect(detail.status).toBe(200);
		expect(JSON.stringify(await detail.json())).not.toContain(hcloud);
		// Idempotent.
		expect(await migrateJobLogs({ secrets: [hcloud] })).toEqual({
			redacted: 0,
			retention: 0,
		});
	});
});

describe("H10 failed-auth limiter", () => {
	itMongo("10 failed authentications per IP, then 429", async () => {
		const t = createTestApp({ config: { wakerToken: "w".repeat(32) } });
		const server = Bun.serve({
			fetch: t.app.fetch,
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const attempt = (ip: string, path: string, headers = {}) =>
				fetch(`${base}${path}`, {
					headers: {
						authorization: "Bearer wrong",
						"x-forwarded-for": `198.51.100.1, ${ip}`,
						...headers,
					},
				});
			const waker = "/internal/waker/v1/assignments";
			const wakerHeaders = {
				"x-waker-location": "fsn1",
				"x-waker-server-id": "123",
			};
			for (let i = 0; i < 10; i += 1) {
				expect((await attempt("203.0.113.5", waker, wakerHeaders)).status).toBe(
					401
				);
			}
			const blocked = await attempt("203.0.113.5", waker, wakerHeaders);
			expect(blocked.status).toBe(429);
			expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
			// The agent tunnel shares the per-IP budget.
			const tunnel = await attempt("203.0.113.5", "/agent/v1/connect", {
				upgrade: "websocket",
				"x-server-id": "507f1f77bcf86cd799439011",
			});
			expect(tunnel.status).toBe(429);
			// Other clients are unaffected.
			expect((await attempt("203.0.113.6", waker, wakerHeaders)).status).toBe(
				401
			);
		} finally {
			server.stop(true);
		}
	});
});
