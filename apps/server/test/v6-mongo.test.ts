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
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import { PlatformLock } from "@alchemy/db/models/platform-lock.model";
import { PlatformStatusSample } from "@alchemy/db/models/platform-status-sample.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { WsTicket } from "@alchemy/db/models/ws-ticket.model";
import {
	type AccountAuditResponse,
	type AccountSessionsResponse,
	AUDIT_CSV_COLUMNS,
} from "@alchemy/shared/account-security";
import type {
	AccountDto,
	ActivityEntryDto,
	HealthReadyDto,
} from "@alchemy/shared/api";
import { NOTIFICATION_MAX_FAILURES } from "@alchemy/shared/notifications";
import {
	METRICS_PATH,
	PLATFORM_ALERT_REPEAT_MS,
	PlatformStatusDtoSchema,
	PROMETHEUS_CONTENT_TYPE,
} from "@alchemy/shared/observability";
import { V6_ROUTES } from "@alchemy/shared/openapi";
import { websocket } from "hono/bun";
import mongoose from "mongoose";

import { runAsActor } from "../src/lib/actor-context";
import { Notifier } from "../src/notifications/notifier";
import {
	notificationsFailed,
	resetCounters,
	wakeToReady,
} from "../src/observability/counters";
import {
	MAX_WAKE_TO_READY_SECONDS,
	observeWakeReady,
} from "../src/observability/wake-to-ready";
import type { DriverContext } from "../src/provisioner/drivers/types";
import { ProvisionerWorker } from "../src/provisioner/worker";
import { CLOSE_ACCESS_REMOVED } from "../src/routes/socket";
import {
	clearExpiredActivityOrigins,
	sweepActivityOriginsDaily,
} from "../src/services/account-audit";
import { logActivity } from "../src/services/activity";
import {
	PlatformWatchdog,
	WATCHDOG_META_ID,
} from "../src/services/platform-watchdog";
import { queueWake } from "../src/services/power";
import {
	createGameServer,
	createTestApp,
	createUser,
	TEST_SESSION_HEADER,
	TEST_USER_HEADER,
	type TestUser,
} from "./helpers/app";
import { AgentRpcFailure, FakeAgent } from "./helpers/fake-agent";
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
	resetCounters();
	if (mongo) {
		await Promise.all([
			ActivityLog.deleteMany({}),
			GameServer.deleteMany({}),
			NotificationChannel.deleteMany({}),
			NotificationOutbox.deleteMany({}),
			PlatformLock.deleteMany({}),
			PlatformStatusSample.deleteMany({}),
			ProvisionJob.deleteMany({}),
			ServerMember.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
			mongoose.connection.collection("session").deleteMany({}),
			mongoose.connection.collection("platform_meta").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;

const DAY_MS = 24 * 60 * 60_000;
const CSV_DISPOSITION =
	/^attachment; filename="alchemy-audit-\d{4}-\d{2}-\d{2}\.csv"$/;

describe("v6 route registry", () => {
	test("every v6 route is mounted", () => {
		const { app } = createTestApp();
		const mounted = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
		for (const route of V6_ROUTES) {
			expect(mounted).toContain(
				`${route.method} ${route.path.replace("{sessionId}", ":sessionId")}`
			);
		}
	});
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function insertSession(
	user: TestUser,
	fields: Record<string, unknown> = {}
): Promise<string> {
	const _id = new mongoose.Types.ObjectId();
	await mongoose.connection.collection("session").insertOne({
		_id,
		createdAt: new Date(Date.now() - 60_000),
		expiresAt: new Date(Date.now() + DAY_MS),
		ipAddress: "203.0.113.5",
		token: `token-${_id.toString()}`,
		updatedAt: new Date(),
		userAgent:
			"Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36",
		userId: new mongoose.Types.ObjectId(user.id),
		...fields,
	});
	return _id.toString();
}

describe("v6 L8 sessions", () => {
	itMongo(
		"lists, revokes one, revokes the others; never the token",
		async () => {
			const t = createTestApp();
			const ada = await createUser("ada");
			const bob = await createUser("bob");
			const current = await insertSession(ada);
			const other = await insertSession(ada, {
				updatedAt: new Date(Date.now() - 30_000),
				userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Expo/1 CFNetwork",
			});
			const third = await insertSession(ada, {
				updatedAt: new Date(Date.now() - 50_000),
			});
			await insertSession(ada, { expiresAt: new Date(Date.now() - 1000) });
			const foreign = await insertSession(bob);
			const as = { [TEST_SESSION_HEADER]: current };

			const listed = await t.request(
				ada,
				"GET",
				"/api/account/sessions",
				undefined,
				as
			);
			expect(listed.status).toBe(200);
			const body = await json<AccountSessionsResponse>(listed);
			expect(body.sessions.map((s) => s.id)).toEqual([current, other, third]);
			expect(body.sessions[0]?.current).toBe(true);
			expect(body.sessions[0]?.device).toBe("Chrome on Windows");
			expect(body.sessions[1]?.client).toBe("native");
			expect(body.sessions[1]?.device).toBe("Alchemy app on iOS");
			expect(JSON.stringify(body)).not.toContain("token-");

			const foreignDelete = await t.request(
				ada,
				"DELETE",
				`/api/account/sessions/${foreign}`,
				undefined,
				as
			);
			expect(foreignDelete.status).toBe(404);
			expect(
				await mongoose.connection.collection("session").countDocuments({
					_id: new mongoose.Types.ObjectId(foreign),
				})
			).toBe(1);

			const removed = await t.request(
				ada,
				"DELETE",
				`/api/account/sessions/${other}`,
				undefined,
				as
			);
			expect(removed.status).toBe(200);
			const revoked = await t.request(
				ada,
				"POST",
				"/api/account/sessions/revoke-others",
				undefined,
				as
			);
			expect(await json(revoked)).toEqual({ revoked: 2 });
			const left = await mongoose.connection
				.collection("session")
				.find({ userId: new mongoose.Types.ObjectId(ada.id) })
				.toArray();
			expect(left.map((row) => row._id.toString())).toEqual([current]);
			const audit = await ActivityLog.find({ userId: ada.id }).lean();
			expect(audit.map((entry) => entry.type).sort()).toEqual([
				"account.session_revoked",
				"account.sessions_revoked",
			]);
			expect(audit.every((entry) => entry.serverId === null)).toBe(true);
		}
	);

	itMongo(
		"revoking a session closes its open sockets; tickets carry the session",
		async () => {
			const t = createTestApp();
			const ada = await createUser("ada");
			const server = await createGameServer(ada.id);
			const serverId = server._id.toString();
			const current = await insertSession(ada);
			const stolen = await insertSession(ada);

			const ticket = await t.request(
				ada,
				"POST",
				"/api/ws-ticket",
				{ serverId },
				{ [TEST_SESSION_HEADER]: stolen }
			);
			expect(ticket.status).toBe(201);
			expect((await WsTicket.findOne({ serverId }).lean())?.sessionId).toBe(
				stolen
			);

			const http = Bun.serve({
				fetch: t.app.fetch,
				hostname: "127.0.0.1",
				port: 0,
				websocket,
			});
			try {
				const open = async (sessionId: string) => {
					const ws = new WebSocket(
						`ws://127.0.0.1:${http.port}/api/servers/${serverId}/ws`,
						{
							headers: {
								[TEST_SESSION_HEADER]: sessionId,
								[TEST_USER_HEADER]: ada.id,
							},
						} as unknown as string[]
					);
					let closedWith: number | null = null;
					const frames: string[] = [];
					ws.addEventListener("close", (event) => {
						closedWith = event.code;
					});
					ws.addEventListener("message", (event) =>
						frames.push(String(event.data))
					);
					await new Promise((resolve, reject) => {
						ws.addEventListener("open", resolve, { once: true });
						ws.addEventListener("error", reject, { once: true });
					});
					await waitFor(() => frames.some((f) => f.includes('"init"')), {
						message: "the init frame",
					});
					return { closed: () => closedWith, ws };
				};
				const attacker = await open(stolen);
				const owner = await open(current);

				const revoked = await t.request(
					ada,
					"POST",
					"/api/account/sessions/revoke-others",
					undefined,
					{ [TEST_SESSION_HEADER]: current }
				);
				expect(revoked.status).toBe(200);
				await waitFor(() => attacker.closed() === CLOSE_ACCESS_REMOVED, {
					message: "the revoked session's socket to close",
				});
				// The caller's own session keeps its socket.
				await Bun.sleep(50);
				expect(owner.closed()).toBeNull();
				owner.ws.close();
			} finally {
				http.stop(true);
			}
		}
	);

	itMongo("API keys get 403 session_required", async () => {
		const t = createTestApp();
		for (const [method, path] of [
			["GET", "/api/account/sessions"],
			["POST", "/api/account/sessions/revoke-others"],
			["GET", "/api/account/audit"],
		] as const) {
			const response = await t.request(null, method, path, undefined, {
				"x-api-key": `agc_${"a".repeat(40)}`,
			});
			expect(response.status).toBe(403);
			expect(
				((await response.json()) as { error: { code: string } }).error.code
			).toBe("session_required");
		}
	});

	itMongo("GET /api/account reports the 2FA state", async () => {
		const t = createTestApp();
		const ada = await createUser("ada");
		const body = await json<AccountDto>(
			await t.request(ada, "GET", "/api/account")
		);
		expect(body.security).toEqual({
			backupCodesRemaining: null,
			twoFactorEnabled: false,
		});
	});
});

// ---------------------------------------------------------------------------
// Audit log and activity visibility
// ---------------------------------------------------------------------------

describe("v6 L8 audit log", () => {
	async function fixture() {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const stranger = await createUser("stranger");
		const server = await createGameServer(owner.id, { name: "Survival" });
		const serverId = server._id.toString();
		await ServerMember.create({
			invitedBy: owner.id,
			permissions: ["console.read"],
			serverId: server._id,
			userId: member.id,
		});
		const as = (ip: string, ua: string, fn: () => Promise<void>) =>
			runAsActor({ actorType: "user", ip, keyId: null, userAgent: ua }, fn);
		await as("198.51.100.1", "OwnerUA", () =>
			logActivity({
				message: "Owner restarted",
				serverId,
				type: "power.restart",
				userId: owner.id,
			})
		);
		await as("198.51.100.2", "MemberUA", () =>
			logActivity({
				message: "Member sent a command",
				serverId,
				type: "console.command",
				userId: member.id,
			})
		);
		await logActivity({
			message: "Backup done",
			serverId,
			type: "backup.ready",
		});
		await ActivityLog.create({
			ip: "198.51.100.3",
			message: "Signed in",
			serverId: null,
			type: "account.sign_in",
			userAgent: "MemberUA",
			userId: member.id,
		});
		return { member, owner, server, serverId, stranger, t };
	}

	itMongo("scopes, IP visibility, paging and server filter", async () => {
		const { member, owner, serverId, stranger, t } = await fixture();
		const ownerAudit = await json<AccountAuditResponse>(
			await t.request(owner, "GET", "/api/account/audit")
		);
		expect(ownerAudit.entries.map((e) => e.type).sort()).toEqual([
			"backup.ready",
			"console.command",
			"power.restart",
		]);
		const memberEntry = ownerAudit.entries.find(
			(e) => e.type === "console.command"
		);
		expect(memberEntry?.ip).toBe("198.51.100.2");
		expect(memberEntry?.userAgent).toBe("MemberUA");
		expect(memberEntry?.serverName).toBe("Survival");

		const memberAudit = await json<AccountAuditResponse>(
			await t.request(member, "GET", "/api/account/audit")
		);
		expect(memberAudit.entries.map((e) => e.type).sort()).toEqual([
			"account.sign_in",
			"console.command",
		]);
		expect(
			memberAudit.entries.find((e) => e.type === "account.sign_in")?.serverId
		).toBeNull();

		const filtered = await json<AccountAuditResponse>(
			await t.request(member, "GET", `/api/account/audit?serverId=${serverId}`)
		);
		expect(filtered.entries.map((e) => e.type)).toEqual(["console.command"]);
		expect(
			(
				await t.request(
					stranger,
					"GET",
					`/api/account/audit?serverId=${serverId}`
				)
			).status
		).toBe(404);

		const page1 = await json<AccountAuditResponse>(
			await t.request(owner, "GET", "/api/account/audit?limit=2")
		);
		expect(page1.entries).toHaveLength(2);
		expect(page1.nextCursor).not.toBeNull();
		const page2 = await json<AccountAuditResponse>(
			await t.request(
				owner,
				"GET",
				`/api/account/audit?limit=2&before=${encodeURIComponent(page1.nextCursor ?? "")}`
			)
		);
		expect(page2.nextCursor).toBeNull();
		expect(
			new Set([...page1.entries, ...page2.entries].map((e) => e.id)).size
		).toBeGreaterThanOrEqual(2);

		// Per-server feed: members see IPs only on their own entries.
		const feed = await json<{ activity: ActivityEntryDto[] }>(
			await t.request(member, "GET", `/api/servers/${serverId}/activity`)
		);
		const own = feed.activity.find((e) => e.type === "console.command");
		const owners = feed.activity.find((e) => e.type === "power.restart");
		expect(own?.ip).toBe("198.51.100.2");
		expect(owners?.ip).toBeUndefined();
		const ownerFeed = await json<{ activity: ActivityEntryDto[] }>(
			await t.request(owner, "GET", `/api/servers/${serverId}/activity`)
		);
		expect(
			ownerFeed.activity.find((e) => e.type === "console.command")?.userAgent
		).toBe("MemberUA");
	});

	itMongo("CSV export and the GDPR export include account events", async () => {
		const { member, t } = await fixture();
		const csv = await t.request(member, "GET", "/api/account/audit?format=csv");
		expect(csv.status).toBe(200);
		expect(csv.headers.get("content-type")).toContain("text/csv");
		expect(csv.headers.get("content-disposition")).toMatch(CSV_DISPOSITION);
		const lines = (await csv.text()).split("\r\n");
		expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
		expect(lines.filter((line) => line.length > 0)).toHaveLength(3);
		expect(lines.join("\n")).toContain("198.51.100.3");

		const exported = await json<{
			activity: { ip?: string; serverId: string; type: string }[];
		}>(await t.request(member, "GET", "/api/account/export"));
		const signIn = exported.activity.find((e) => e.type === "account.sign_in");
		expect(signIn?.serverId).toBe("");
		expect(signIn?.ip).toBe("198.51.100.3");
	});

	itMongo("IP retention sweep clears old origins once a day", async () => {
		const old = new Date(Date.now() - 91 * DAY_MS);
		await ActivityLog.create({
			createdAt: old,
			ip: "192.0.2.1",
			message: "old",
			serverId: null,
			type: "account.sign_in",
			userAgent: "UA",
			userId: "u1",
		});
		await ActivityLog.create({
			ip: "192.0.2.2",
			message: "new",
			serverId: null,
			type: "account.sign_in",
			userAgent: "UA",
			userId: "u1",
		});
		expect(await sweepActivityOriginsDaily()).toBe(1);
		// The day's lease is taken: other instances (and later ticks) skip.
		expect(await sweepActivityOriginsDaily()).toBeNull();
		const rows = await ActivityLog.find().sort({ createdAt: 1 }).lean();
		expect(rows[0]?.ip).toBeUndefined();
		expect(rows[0]?.userAgent).toBeUndefined();
		expect(rows[1]?.ip).toBe("192.0.2.2");
		expect(await clearExpiredActivityOrigins()).toBe(0);
		expect(
			await sweepActivityOriginsDaily(new Date(Date.now() + DAY_MS + 60_000))
		).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Slack: permanent failures disable the channel at once
// ---------------------------------------------------------------------------

describe("v6 F1 Slack channels", () => {
	itMongo("a deleted Slack webhook disables the channel at once", async () => {
		const posted: string[] = [];
		const notifier = new Notifier({
			email: null,
			fetch: ((_url: string, init: RequestInit) => {
				posted.push(String(init.body));
				return Promise.resolve(new Response("no_service", { status: 404 }));
			}) as unknown as typeof fetch,
			resolveHost: () => Promise.resolve(["93.184.216.34"]),
			secret: "s".repeat(32),
			webUrl: "https://app.test",
			workerId: "test",
		});
		const t = createTestApp({ notifier });
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const created = await t.request(
			owner,
			"POST",
			`/api/servers/${serverId}/notifications`,
			{
				events: ["backup.failed"],
				kind: "slack",
				target: "https://hooks.slack.com/services/T000/B000/XXXX",
			}
		);
		expect(created.status).toBe(201);
		const tested = await t.request(
			owner,
			"POST",
			`/api/servers/${serverId}/notifications/${((await created.json()) as { channel: { id: string } }).channel.id}/test`
		);
		expect(((await tested.json()) as { ok: boolean }).ok).toBe(false);
		await notifier.emit(serverId, {
			data: {},
			event: "backup.failed",
			message: "Backup failed",
		});
		await notifier.settle();
		await notifier.deliverDue();
		const channel = await NotificationChannel.findOne({ serverId }).lean();
		expect(channel?.enabled).toBe(false);
		expect(channel?.disabledReason).toBe("too_many_failures");
		expect(channel?.failCount).toBe(NOTIFICATION_MAX_FAILURES);
		expect(posted.length).toBeGreaterThanOrEqual(2);
		expect(JSON.parse(posted[0] ?? "{}").blocks).toBeDefined();
		expect(notificationsFailed.samples()).toEqual([
			{ labels: { kind: "slack" }, value: 1 },
		]);
		await notifier.stop();
	});
});

// ---------------------------------------------------------------------------
// M1 prepareShutdown in the provisioner
// ---------------------------------------------------------------------------

describe("v6 M1 prepareShutdown", () => {
	const PREPARED = {
		durationMs: 1200,
		ok: true,
		stoppedGame: true,
		synced: true,
		unmounted: true,
	};

	async function setup(options: {
		action?: "hibernate" | "destroy" | "redeploy";
		desiredState?: "running" | "stopped";
		driverFails?: boolean;
		features?: string[];
		prepare?: () => unknown;
	}) {
		const t = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		if (options.desiredState) {
			await GameServer.updateOne(
				{ _id: server._id },
				{ $set: { desiredState: options.desiredState } }
			);
		}
		const order: string[] = [];
		const agent = new FakeAgent(t.deps.hub, serverId, {
			features: options.features ?? ["prepare-shutdown"],
			handlers: {
				"host.cancelShutdown": () => {
					order.push("cancel");
					return { ok: true, remounted: true };
				},
				"host.prepareShutdown": (params) => {
					order.push(`prepare:${JSON.stringify(params)}`);
					return options.prepare ? options.prepare() : PREPARED;
				},
				"power.start": () => {
					order.push("start");
					return { ok: true };
				},
				"power.stop": () => {
					order.push("stop");
					return { ok: true };
				},
				"status.get": () => ({ state: "stopped" }),
			},
		});
		await agent.connect();
		const worker = new ProvisionerWorker({
			bus: t.deps.bus,
			driver: {
				name: "local",
				run: (ctx: DriverContext) => {
					order.push(`driver:${ctx.action}`);
					return options.driverFails
						? Promise.reject(new Error("hetzner exploded"))
						: Promise.resolve({});
				},
			},
			hub: t.deps.hub,
			queue: t.deps.queue,
			store: t.deps.store,
		});
		const job = await ProvisionJob.create({
			action: options.action ?? "hibernate",
			lockedAt: new Date(),
			lockedBy: worker.workerId,
			maxAttempts: 1,
			serverId: server._id,
			status: "running",
		});
		await worker.runJob(job, new AbortController().signal);
		const log = (await ProvisionJob.findById(job._id).lean())?.log ?? "";
		return { log, order };
	}

	itMongo("prepares before the VM is deleted", async () => {
		const { log, order } = await setup({ action: "destroy" });
		expect(order).toEqual([
			'prepare:{"reason":"destroy","unmount":true}',
			"driver:destroy",
		]);
		expect(log).toContain(
			"prepare-shutdown: game stopped, synced, data volume unmounted in 1200 ms"
		);
	});

	itMongo("a redeploy never unmounts", async () => {
		const { order } = await setup({ action: "redeploy" });
		expect(order[0]).toBe('prepare:{"reason":"redeploy","unmount":false}');
	});

	itMongo("skipped (with the graceful stop) without the feature", async () => {
		const { log, order } = await setup({ features: [] });
		expect(order).toEqual(["stop", "driver:hibernate"]);
		expect(log).toContain("the agent does not support it");
	});

	itMongo("cancels when the delete fails", async () => {
		const { log, order } = await setup({ driverFails: true });
		expect(order).toEqual([
			'prepare:{"reason":"hibernate","unmount":true}',
			"driver:hibernate",
			"cancel",
		]);
		expect(log).toContain("cancel-shutdown: data volume remounted");
		expect(log).toContain("The game stays stopped.");
	});

	itMongo("a failed redeploy restarts the game it stopped", async () => {
		const { order } = await setup({ action: "redeploy", driverFails: true });
		expect(order.slice(-2)).toEqual(["cancel", "start"]);
	});

	itMongo(
		"a successful redeploy that keeps the VM starts the game again",
		async () => {
			const { log, order } = await setup({
				action: "redeploy",
				desiredState: "running",
			});
			expect(order).toEqual([
				'prepare:{"reason":"redeploy","unmount":false}',
				"driver:redeploy",
				"cancel",
				"start",
			]);
			expect(log).toContain("Game started again.");
			expect((await ProvisionJob.findOne().lean())?.status).toBe("succeeded");
		}
	);

	itMongo(
		"a successful redeploy of a stopped server leaves it stopped",
		async () => {
			const { order } = await setup({
				action: "redeploy",
				desiredState: "stopped",
			});
			expect(order).toEqual([
				'prepare:{"reason":"redeploy","unmount":false}',
				"driver:redeploy",
				"cancel",
			]);
		}
	);

	itMongo("continues after a timeout", async () => {
		const { log, order } = await setup({
			prepare: () => {
				throw new AgentRpcFailure("timeout", "timed out");
			},
		});
		expect(order).toEqual([
			'prepare:{"reason":"hibernate","unmount":true}',
			"driver:hibernate",
		]);
		expect(log).toContain("prepare-shutdown failed");
		expect((await ProvisionJob.findOne().lean())?.status).toBe("succeeded");
	});
});

// ---------------------------------------------------------------------------
// H1 SNAT and L13 wake-to-ready
// ---------------------------------------------------------------------------

describe("v6 agent reports", () => {
	itMongo("persists SNAT from health events next to egress", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const agent = new FakeAgent(t.deps.hub, serverId, {
			features: ["agent-health"],
		});
		await agent.connect();
		await agent.event({
			egress: "active",
			event: "health",
			sftp: null,
			snat: "active",
		});
		const stored = await GameServer.findById(serverId).lean();
		expect(stored?.agent?.egress).toBe("active");
		expect(stored?.agent?.snat).toBe("active");
	});

	itMongo("observes wake-to-ready once, labelled by source", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, {
			desiredState: "hibernated",
			location: "nbg1",
			status: "hibernated",
		});
		const serverId = server._id.toString();
		await queueWake(t.deps, server, null, { source: "waker" });
		const queued = await GameServer.findById(serverId).lean();
		expect(queued?.wakeRequest?.source).toBe("waker");
		await GameServer.updateOne(
			{ _id: serverId },
			{
				$set: {
					status: "waking",
					"wakeRequest.at": new Date(Date.now() - 40_000),
				},
			}
		);
		const agent = new FakeAgent(t.deps.hub, serverId);
		await agent.connect("running");
		await waitFor(
			async () =>
				(await GameServer.findById(serverId).lean())?.wakeRequest === null,
			{ message: "the wake request to clear" }
		);
		await agent.event({ event: "state", state: "running" });
		const samples = wakeToReady.samples();
		const count = samples.find((s) => s.suffix === "_count");
		expect(count).toEqual({
			labels: { location: "nbg1", source: "waker" },
			suffix: "_count",
			value: 1,
		});
		const bucket45 = samples.find((s) => s.labels?.le === "45");
		expect(bucket45?.value).toBe(1);
	});
});

describe("v6 L13 leftover wake requests", () => {
	itMongo("a request older than the cap is cleared, not recorded", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, { location: "fsn1" });
		const serverId = server._id.toString();
		await GameServer.updateOne(
			{ _id: serverId },
			{
				$set: {
					wakeRequest: {
						at: new Date(Date.now() - (MAX_WAKE_TO_READY_SECONDS + 60) * 1000),
						source: "manual",
					},
				},
			}
		);
		expect(await observeWakeReady(serverId)).toBeNull();
		expect(
			(await GameServer.findById(serverId).lean())?.wakeRequest
		).toBeNull();
		expect(
			wakeToReady.samples().find((sample) => sample.suffix === "_count")
		).toBeUndefined();
	});

	itMongo("a wake that fails for good clears its request", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, {
			desiredState: "running",
			status: "waking",
		});
		await GameServer.updateOne(
			{ _id: server._id },
			{ $set: { wakeRequest: { at: new Date(), source: "manual" } } }
		);
		const worker = new ProvisionerWorker({
			bus: t.deps.bus,
			driver: {
				name: "local",
				run: () => Promise.reject(new Error("hetzner exploded")),
			},
			hub: t.deps.hub,
			queue: t.deps.queue,
			store: t.deps.store,
		});
		const job = await ProvisionJob.create({
			action: "wake",
			attempts: 1,
			lockedAt: new Date(),
			lockedBy: worker.workerId,
			maxAttempts: 1,
			serverId: server._id,
			status: "running",
		});
		await worker.runJob(job, new AbortController().signal);
		const after = await GameServer.findById(server._id).lean();
		expect(after?.status).toBe("error");
		expect(after?.wakeRequest).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// OBS-2 metrics, OBS-3 watchdog, L12 status
// ---------------------------------------------------------------------------

describe("v6 metrics, watchdog and status", () => {
	itMongo("metrics need METRICS_TOKEN and a matching bearer", async () => {
		const closed = createTestApp();
		expect((await closed.request(null, "GET", METRICS_PATH)).status).toBe(404);
		const token = "m".repeat(32);
		const t = createTestApp({ config: { metricsToken: token } });
		expect((await t.request(null, "GET", METRICS_PATH)).status).toBe(401);
		expect(
			(
				await t.request(null, "GET", METRICS_PATH, undefined, {
					authorization: "Bearer wrong",
				})
			).status
		).toBe(401);
		const owner = await createUser("owner");
		await createGameServer(owner.id, { status: "hibernated" });
		await t.request(null, "GET", "/api/catalog");
		const ok = await t.request(null, "GET", METRICS_PATH, undefined, {
			authorization: `Bearer ${token}`,
		});
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-type")).toBe(PROMETHEUS_CONTENT_TYPE);
		const text = await ok.text();
		expect(text).toContain('alchemy_servers{status="hibernated"} 1');
		expect(text).toContain(
			'alchemy_http_requests_total{method="GET",route="/api/catalog",status_class="2xx"} 1'
		);
		expect(text).toContain("# TYPE alchemy_agents_connected gauge");
	});

	const healthy = (): HealthReadyDto => ({
		agents: { connected: 0, unreachable: 0 },
		draining: false,
		mongo: { latencyMs: 1, ok: true },
		ok: true,
		provisioner: {
			lastTickAt: null,
			oldestQueuedAgeSec: null,
			queued: 0,
			running: 0,
		},
		scheduler: { lastTickAt: null },
		state: { kind: "local", lastBackupAt: null },
		usage: { pendingOlderThan1h: 0 },
		wakers: { fsn1: 5 },
	});

	itMongo(
		"watchdog opens, repeats, survives restarts and resolves",
		async () => {
			let health = healthy();
			health.wakers = { fsn1: 900 };
			const mails: string[] = [];
			const hooks: string[] = [];
			const make = () =>
				new PlatformWatchdog({
					config: {
						alchemyState: { kind: "local", url: null },
						opsAlertWebhookUrl: "https://hooks.slack.com/services/T/B/OPS",
						provisionerDriver: "local",
						wakerLocations: ["fsn1", "nbg1"],
					},
					emailOperators: (subject) => {
						mails.push(subject);
						return Promise.resolve();
					},
					fetch: ((_url: string, init: RequestInit) => {
						hooks.push(String(init.body));
						return Promise.resolve(new Response("ok"));
					}) as unknown as typeof fetch,
					readiness: () => Promise.resolve(health),
				});
			const t0 = new Date();
			const first = make();
			const opened = await first.tick(t0);
			expect(opened?.map((n) => `${n.phase}:${n.alert.key}`).sort()).toEqual([
				"opened:waker_stale:fsn1",
				"opened:waker_stale:nbg1",
			]);
			// The local driver keeps no state to back up: no state_backup alert.
			expect(mails).toHaveLength(2);
			expect(hooks).toHaveLength(2);
			expect(JSON.parse(hooks[0] ?? "{}").text).toContain("ALERT");

			expect(await first.tick(new Date(t0.getTime() + 60_000))).toEqual([]);
			// Another instance cannot take the lease while it is held.
			expect(await make().tick(new Date(t0.getTime() + 61_000))).toBeNull();

			// Restart: a new process after the lease, same open set, no re-alert.
			await first.stop();
			const second = make();
			expect(await second.tick(new Date(t0.getTime() + 120_000))).toEqual([]);
			const repeated = await second.tick(
				new Date(t0.getTime() + PLATFORM_ALERT_REPEAT_MS + 1000)
			);
			expect(repeated?.map((n) => n.phase)).toEqual(["repeat", "repeat"]);

			health = healthy();
			health.wakers = { fsn1: 5, nbg1: 3 };
			const resolved = await second.tick(
				new Date(t0.getTime() + PLATFORM_ALERT_REPEAT_MS + 61_000)
			);
			expect(resolved?.map((n) => n.phase)).toEqual(["resolved", "resolved"]);
			const meta = await mongoose.connection
				.collection<{ _id: string; open?: object }>("platform_meta")
				.findOne({ _id: WATCHDOG_META_ID });
			expect(meta?.open).toEqual({});
			expect(mails).toHaveLength(6);
			// One status sample per evaluated tick.
			expect(await PlatformStatusSample.countDocuments()).toBe(5);
			await second.stop();
		}
	);

	itMongo(
		"a draining watchdog keeps open alerts, records no sample and hands over the lease",
		async () => {
			let health = healthy();
			health.wakers = { fsn1: 900 };
			const mails: string[] = [];
			const make = () =>
				new PlatformWatchdog({
					config: {
						alchemyState: { kind: "local", url: null },
						opsAlertWebhookUrl: null,
						provisionerDriver: "local",
						wakerLocations: ["fsn1"],
					},
					emailOperators: (subject) => {
						mails.push(subject);
						return Promise.resolve();
					},
					readiness: () => Promise.resolve(health),
				});
			const t0 = new Date();
			const old = make();
			expect((await old.tick(t0))?.map((n) => n.phase)).toEqual(["opened"]);
			expect(await PlatformStatusSample.countDocuments()).toBe(1);

			// SIGTERM: readiness reports draining (and so not ok).
			health = { ...health, draining: true, ok: false };
			expect(await old.tick(new Date(t0.getTime() + 60_000))).toBeNull();
			expect(mails).toHaveLength(1);
			expect(await PlatformStatusSample.countDocuments()).toBe(1);
			const meta = await mongoose.connection
				.collection<{ _id: string; open?: Record<string, unknown> }>(
					"platform_meta"
				)
				.findOne({ _id: WATCHDOG_META_ID });
			expect(Object.keys(meta?.open ?? {})).toEqual(["waker_stale:fsn1"]);

			// The lease was released: the new instance takes over at once
			// and does not re-alert.
			health = { ...health, draining: false, ok: true };
			const next = make();
			expect(await next.tick(new Date(t0.getTime() + 61_000))).toEqual([]);
			expect(mails).toHaveLength(1);
			await next.stop();
			await old.stop();
		}
	);

	itMongo(
		"watchdog alerts state backups only for local Alchemy state",
		async () => {
			const mails: string[] = [];
			const watchdog = new PlatformWatchdog({
				config: {
					alchemyState: { kind: "local", url: null },
					opsAlertWebhookUrl: null,
					provisionerDriver: "alchemy",
					wakerLocations: [],
				},
				emailOperators: (subject) => {
					mails.push(subject);
					return Promise.resolve();
				},
				readiness: () => Promise.resolve(healthy()),
			});
			const notices = await watchdog.tick();
			expect(notices?.map((n) => n.alert.kind)).toEqual(["state_backup_stale"]);
			await watchdog.stop();
		}
	);

	itMongo("/api/status is public with daily uptime history", async () => {
		const yesterday = new Date(Date.now() - DAY_MS);
		await PlatformStatusSample.insertMany([
			{ at: yesterday, components: {}, status: "operational" },
			{ at: yesterday, components: {}, status: "operational" },
			{ at: yesterday, components: {}, status: "operational" },
			{ at: yesterday, components: {}, status: "degraded" },
		]);
		const t = createTestApp();
		const response = await t.request(null, "GET", "/api/status");
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("public, max-age=30");
		const body = PlatformStatusDtoSchema.parse(await response.json());
		expect(body.status).toBe("operational");
		expect(body.components.map((c) => c.status)).toEqual([
			"operational",
			"operational",
			"operational",
		]);
		expect(body.history).toHaveLength(90);
		const day = body.history?.find(
			(entry) => entry.date === yesterday.toISOString().slice(0, 10)
		);
		expect(day).toEqual({
			date: yesterday.toISOString().slice(0, 10),
			uptimePct: 75,
			worst: "degraded",
		});
		expect(body.history?.[0]?.uptimePct).toBeNull();
	});

	itMongo("/api/status has no history before the first sample", async () => {
		const t = createTestApp();
		const body = PlatformStatusDtoSchema.parse(
			await (await t.request(null, "GET", "/api/status")).json()
		);
		expect(body.history).toBeUndefined();
	});
});
