import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";

import type { PolarClient } from "@alchemy/auth/lib/payments";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { BackupRecord } from "@alchemy/db/models/backup-record.model";
import { FleetRollout } from "@alchemy/db/models/fleet-rollout.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { PlatformLock } from "@alchemy/db/models/platform-lock.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { TrialAccount } from "@alchemy/db/models/trial-account.model";
import { TrialClaim } from "@alchemy/db/models/trial-claim.model";
import { WsTicket } from "@alchemy/db/models/ws-ticket.model";
import type { ServerSocketMessage } from "@alchemy/shared/api";
import type { CreateApiKeyResponse } from "@alchemy/shared/api-keys";
import { apiKeyHasAccountScope } from "@alchemy/shared/api-keys";
import { DOMAIN_PENDING_TTL_MS } from "@alchemy/shared/domains";
import type { Backup } from "@alchemy/shared/protocol";
import { websocket } from "hono/bun";
import mongoose from "mongoose";
import { canonicalEmail } from "../src/lib/canonical-email";
import { CLOSE_ACCESS_REMOVED } from "../src/routes/socket";
import { subdomainAvailability } from "../src/services/domains";
import { releaseDeletedServerNames } from "../src/services/server-delete";
import {
	TRIAL_MAX_PER_NETWORK,
	trialNetworkPrefix,
} from "../src/services/trial";
import { redeemWsTicket } from "../src/services/ws-tickets";
import {
	createGameServer,
	createTestApp,
	createUser,
	type TestUser,
} from "./helpers/app";
import { AgentRpcFailure, FakeAgent } from "./helpers/fake-agent";
import { startTestMongo, type TestMongo } from "./helpers/mongo";
import { S3Stub } from "./helpers/s3-stub";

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
			ProvisionJob.deleteMany({}),
			PlatformLock.deleteMany({}),
			BackupRecord.deleteMany({}),
			FleetRollout.deleteMany({}),
			TrialAccount.deleteMany({}),
			TrialClaim.deleteMany({}),
			WsTicket.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
			mongoose.connection.collection("apikey").deleteMany({}),
		]);
	}
});

const itMongo = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
	test(
		name,
		async () => {
			if (!mongo) {
				return;
			}
			await fn();
		},
		timeout
	);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;

const errorOf = async (response: Response) =>
	(
		await json<{
			error: { code: string; details?: { reason?: string } };
		}>(response)
	).error;

const TRIAL_INPUT = {
	acceptEula: true,
	gameId: "minecraft-java",
	location: "fsn1",
	name: "Free one",
	planId: "spark",
	trial: true,
};

async function createKey(
	request: ReturnType<typeof createTestApp>["request"],
	user: TestUser,
	scope: Record<string, unknown>
): Promise<CreateApiKeyResponse> {
	const response = await request(user, "POST", "/api/account/api-keys", {
		name: "ci",
		scope,
	});
	expect(response.status).toBe(201);
	return json<CreateApiKeyResponse>(response);
}

describe("trial upgrade billing", () => {
	const polar = {
		checkouts: {
			create: () =>
				Promise.resolve({ id: "chk_up", url: "https://polar.test/chk_up" }),
		},
	} as unknown as PolarClient;

	itMongo(
		"usage billing: the upgrade needs a checkout, then the server is metered",
		async () => {
			const { deps, request } = createTestApp({
				billingMode: "usage",
				polar,
				products: { blaze: "prod_blaze", ember: "prod_ember" },
			});
			const owner = await createUser("usage-trial");
			const created = await request(owner, "POST", "/api/servers", TRIAL_INPUT);
			expect(created.status).toBe(201);
			const { server } = await json<{ server: { id: string } }>(created);
			await deps.queue.cancelQueued(server.id, "test");
			await GameServer.updateOne(
				{ _id: server.id },
				{ $set: { status: "hibernated" } }
			);

			const upgrade = await request(
				owner,
				"POST",
				`/api/servers/${server.id}/plan`,
				{ planId: "ember" }
			);
			expect(upgrade.status).toBe(402);
			expect((await errorOf(upgrade)).code).toBe("checkout_required");
			const waiting = await GameServer.findById(server.id).lean();
			expect(waiting?.trial?.active).toBe(true);
			expect(waiting?.trial?.upgradePlanId).toBe("ember");
			expect(waiting?.billing.mode).toBe("free");

			await deps.billing.webhookHandlers().onOrderPaid?.({
				data: {
					checkoutId: "chk_up",
					customer: { externalId: owner.id },
					customerId: "cus_usage",
					metadata: { serverId: server.id },
					productId: "prod_ember",
					subscription: null,
					subscriptionId: null,
				},
			} as never);
			const upgraded = await GameServer.findById(server.id).lean();
			expect(upgraded?.trial).toBeNull();
			expect(upgraded?.planId).toBe("ember");
			expect(upgraded?.billing.mode).toBe("usage");
			expect(upgraded?.billing.polarCustomerId).toBe("cus_usage");
			expect(upgraded?.billing.meteredThrough).not.toBeNull();
			// The usage meter's selection picks it up.
			expect(
				await GameServer.exists({ _id: server.id, "billing.mode": "usage" })
			).not.toBeNull();
		}
	);

	itMongo("billing disabled: the upgrade applies at once, free", async () => {
		const { deps, request } = createTestApp();
		const owner = await createUser("free-trial");
		const { server } = await json<{ server: { id: string } }>(
			await request(owner, "POST", "/api/servers", TRIAL_INPUT)
		);
		await deps.queue.cancelQueued(server.id, "test");
		await GameServer.updateOne(
			{ _id: server.id },
			{ $set: { status: "hibernated" } }
		);
		const upgrade = await request(
			owner,
			"POST",
			`/api/servers/${server.id}/plan`,
			{ planId: "ember" }
		);
		expect(upgrade.status).toBe(200);
		const fresh = await GameServer.findById(server.id).lean();
		expect(fresh?.trial).toBeNull();
		expect(fresh?.billing.mode).toBe("free");
	});
});

describe("trial abuse limits", () => {
	itMongo("one trial per canonical email address across accounts", async () => {
		const { request } = createTestApp();
		const first = await createUser("first", { email: "Jo.Doe+a@gmail.com" });
		const second = await createUser("second", {
			email: "jodoe+other@googlemail.com",
		});
		expect(
			(await request(first, "POST", "/api/servers", TRIAL_INPUT)).status
		).toBe(201);
		const refused = await request(second, "POST", "/api/servers", {
			...TRIAL_INPUT,
			name: "Second",
		});
		expect(refused.status).toBe(403);
		expect(await errorOf(refused)).toMatchObject({
			code: "trial_unavailable",
			details: { reason: "email_used" },
		});
		expect(await TrialClaim.countDocuments()).toBe(1);
		expect((await TrialClaim.findOne().lean())?.canonicalEmail).toBe(
			"jodoe@gmail.com"
		);
		// The status the deploy wizard reads says so up front.
		expect(
			await json<{ eligible: boolean; reason: string | null }>(
				await request(second, "GET", "/api/account/trial")
			)
		).toMatchObject({ eligible: false, reason: "email_used" });
		expect(
			await json<{ eligible: boolean; reason: string | null }>(
				await request(first, "GET", "/api/account/trial")
			)
		).toMatchObject({ reason: "already_has_trial" });
	});

	itMongo("trials per network are capped over the window", async () => {
		const { deps } = createTestApp();
		const now = Date.now();
		for (let index = 0; index < TRIAL_MAX_PER_NETWORK; index += 1) {
			await TrialClaim.create({
				canonicalEmail: `other${index}@example.test`,
				createdAt: new Date(now - index * 60_000),
				ipPrefix: "2001:db8:1:2::/64",
				userId: `other-${index}`,
			});
		}
		const user = await createUser("net");
		const input = { gameId: "minecraft-java", planId: "spark" };
		await expect(
			deps.trial.assertCanCreate(user, input, "2001:db8:1:2:aaaa::7")
		).rejects.toMatchObject({
			code: "trial_unavailable",
			details: { reason: "network_limit" },
		});
		// Another network (and loopback in development) is not limited.
		await deps.trial.assertCanCreate(user, input, "2001:db8:9:9::1");
		await deps.trial.assertCanCreate(user, input, "127.0.0.1");
	});
});

describe("API key scope on account actions", () => {
	itMongo(
		"narrow keys cannot create servers, use the general AI or leave a server",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("scoped");
			const host = await createUser("host");
			const server = await createGameServer(owner.id);
			const shared = await createGameServer(host.id, { slug: "mc-shared1" });
			const membership = await ServerMember.create({
				invitedBy: host.id,
				permissions: ["console.read"],
				serverId: shared._id,
				userId: owner.id,
			});
			const narrow = await createKey(request, owner, {
				permissions: ["console.read"],
				serverIds: [server._id.toString(), shared._id.toString()],
			});
			const auth = { authorization: `Bearer ${narrow.key}` };
			const body = {
				acceptEula: true,
				gameId: "minecraft-java",
				location: "fsn1",
				name: "Via key",
				planId: "ember",
			};
			const create = await request(null, "POST", "/api/servers", body, auth);
			expect(create.status).toBe(403);
			expect(
				(await request(null, "POST", "/ai", { messages: [] }, auth)).status
			).toBe(403);
			const leave = await request(
				null,
				"DELETE",
				`/api/servers/${shared._id}/members/${membership._id}`,
				undefined,
				auth
			);
			expect(leave.status).toBe(403);
			expect(await ServerMember.exists({ _id: membership._id })).not.toBeNull();

			const full = await createKey(request, owner, {
				ownerKey: true,
				permissions: ["console.read"],
				serverIds: "*",
			});
			expect(
				(
					await request(null, "POST", "/api/servers", body, {
						authorization: `Bearer ${full.key}`,
					})
				).status
			).toBe(201);
			expect((await request(owner, "POST", "/api/servers", body)).status).toBe(
				201
			);
		}
	);
});

describe("API key revocation and sockets", () => {
	itMongo(
		"deleting a key closes its socket and voids its tickets",
		async () => {
			const t = createTestApp();
			const owner = await createUser("sock");
			const server = await createGameServer(owner.id);
			const serverId = server._id.toString();
			const created = await createKey(t.request, owner, {
				permissions: ["console.read", "console.write"],
				serverIds: [serverId],
			});
			const ticketResponse = await t.request(
				null,
				"POST",
				"/api/ws-ticket",
				{ serverId },
				{ authorization: `Bearer ${created.key}` }
			);
			expect(ticketResponse.status).toBe(201);
			const { ticket } = await json<{ ticket: string }>(ticketResponse);
			const http = Bun.serve({
				fetch: t.app.fetch,
				hostname: "127.0.0.1",
				port: 0,
				websocket,
			});
			try {
				const frames: ServerSocketMessage[] = [];
				const ws = new WebSocket(
					`ws://127.0.0.1:${http.port}/api/servers/${serverId}/ws`,
					{ headers: { "x-api-key": created.key } } as unknown as string[]
				);
				const closed = new Promise<number>((resolve) =>
					ws.addEventListener("close", (event) => resolve(event.code))
				);
				ws.addEventListener("message", (event) =>
					frames.push(JSON.parse(String(event.data)))
				);
				await new Promise((resolve, reject) => {
					ws.addEventListener("open", resolve, { once: true });
					ws.addEventListener("error", reject, { once: true });
				});
				for (
					let i = 0;
					i < 100 && !frames.some((f) => f.type === "init");
					i += 1
				) {
					await Bun.sleep(20);
				}
				expect(frames.some((f) => f.type === "init")).toBe(true);

				const removed = await t.request(
					owner,
					"DELETE",
					`/api/account/api-keys/${created.apiKey.id}`
				);
				expect(removed.status).toBe(200);
				expect(await closed).toBe(CLOSE_ACCESS_REMOVED);
				expect(await redeemWsTicket(ticket, serverId)).toBeNull();
				expect(
					await WsTicket.countDocuments({ keyId: created.apiKey.id })
				).toBe(0);
			} finally {
				http.stop(true);
			}
		}
	);

	itMongo("disabled and narrowed keys are re-checked", async () => {
		const { deps, request } = createTestApp();
		const owner = await createUser("recheck");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const created = await createKey(request, owner, {
			permissions: ["console.read", "console.write"],
			serverIds: [serverId],
		});
		const keyId = created.apiKey.id;
		expect(await deps.apiKeys.currentScope(owner.id, keyId)).toMatchObject({
			permissions: ["console.read", "console.write"],
		});
		await WsTicket.create({
			_id: "ticket-hash",
			expireAt: new Date(Date.now() + 30_000),
			keyId,
			scope: created.apiKey.scope,
			serverId,
			userId: owner.id,
		});
		const narrowed = await request(
			owner,
			"PATCH",
			`/api/account/api-keys/${keyId}`,
			{ scope: { permissions: ["console.read"], serverIds: [serverId] } }
		);
		expect(narrowed.status).toBe(200);
		expect(
			(await deps.apiKeys.currentScope(owner.id, keyId))?.permissions
		).toEqual(["console.read"]);
		expect(await WsTicket.countDocuments({ keyId })).toBe(0);
		await request(owner, "PATCH", `/api/account/api-keys/${keyId}`, {
			enabled: false,
		});
		expect(await deps.apiKeys.currentScope(owner.id, keyId)).toBeNull();
	});
});

describe("names of deleted servers", () => {
	itMongo("deleting frees the label; the backfill frees old ones", async () => {
		const { request } = createTestApp({ config: { dnsZone: "play.test" } });
		const owner = await createUser("labels");
		const pending = await createGameServer(owner.id, {
			status: "pending_payment",
			subdomain: "castle",
		});
		expect((await subdomainAvailability("castle", "play.test")).reason).toBe(
			"taken"
		);
		const deleted = await request(
			owner,
			"DELETE",
			`/api/servers/${pending._id}`
		);
		expect(deleted.status).toBe(200);
		const fresh = await GameServer.findById(pending._id).lean();
		expect(fresh?.status).toBe("deleted");
		expect(fresh?.subdomain).toBeUndefined();
		expect((await subdomainAvailability("castle", "play.test")).available).toBe(
			true
		);

		// Deleted before this release: the label and domains stay until the backfill.
		await createGameServer(owner.id, {
			customDomains: [
				{
					createdAt: new Date(),
					failures: 0,
					host: "play.example.com",
					lastCheckedAt: null,
					lastError: null,
					status: "verified",
					verifiedAt: new Date(),
					verifyToken: "tok",
				},
			],
			slug: "mc-old0001",
			status: "deleted",
			subdomain: "keep",
		});
		expect((await subdomainAvailability("keep", "play.test")).available).toBe(
			true
		);
		expect(await releaseDeletedServerNames()).toBe(1);
		const old = await GameServer.findOne({ slug: "mc-old0001" }).lean();
		expect(old?.subdomain).toBeUndefined();
		expect(old?.customDomains).toEqual([]);
		expect(await releaseDeletedServerNames()).toBe(0);
	});

	itMongo(
		"stale custom domain claims give way, live ones conflict",
		async () => {
			const { deps } = createTestApp({ config: { dnsZone: "play.test" } });
			const owner = await createUser("squat");
			const claimant = await createUser("claimant");
			const domain = (
				host: string,
				status: string,
				createdAt = new Date()
			) => ({
				createdAt,
				failures: 0,
				host,
				lastCheckedAt: null,
				lastError: null,
				status,
				verifiedAt: status === "verified" ? new Date() : null,
				verifyToken: "tok",
			});
			const expired = new Date(Date.now() - DOMAIN_PENDING_TTL_MS - 60_000);
			await createGameServer(owner.id, {
				customDomains: [domain("a.example.com", "pending")],
				slug: "mc-gone0001",
				status: "deleting",
			});
			await createGameServer(owner.id, {
				customDomains: [
					domain("b.example.com", "failed"),
					domain("c.example.com", "pending", expired),
					domain("d.example.com", "verified"),
					domain("e.example.com", "pending"),
				],
				slug: "mc-held0001",
			});
			const mine = await createGameServer(claimant.id, { slug: "mc-mine0001" });
			let current = mine;
			for (const host of ["a.example.com", "b.example.com", "c.example.com"]) {
				current = await deps.domains.add(current, host);
				expect(current.customDomains.map((d) => d.host)).toContain(host);
			}
			const other = await createGameServer(claimant.id, {
				slug: "mc-mine0002",
			});
			for (const host of ["d.example.com", "e.example.com"]) {
				await expect(deps.domains.add(other, host)).rejects.toMatchObject({
					code: "domain_taken",
				});
			}
			const held = await GameServer.findOne({ slug: "mc-held0001" }).lean();
			expect(held?.customDomains.map((d) => d.host)).toEqual([
				"d.example.com",
				"e.example.com",
			]);
		}
	);
});

describe("world and version routes", () => {
	itMongo(
		"an agent without worlds answers 409 before any backup or stop",
		async () => {
			const { deps, request } = createTestApp();
			const owner = await createUser("old-worlds");
			const server = await createGameServer(owner.id);
			const id = server._id.toString();
			const agent = new FakeAgent(deps.hub, id, {
				features: [],
				handlers: { "status.get": () => ({ state: "running" }) },
			});
			await agent.connect();
			const response = await request(
				owner,
				"POST",
				`/api/servers/${id}/worlds/activate`,
				{ backup: true, name: "lobby" }
			);
			expect(response.status).toBe(409);
			expect((await errorOf(response)).code).toBe("agent_outdated");
			expect(
				agent.calls.filter((c) =>
					["backup.create", "power.stop"].includes(c.method)
				)
			).toEqual([]);
		}
	);

	itMongo("a non-activating import stops and restarts the game", async () => {
		const { deps, request } = createTestApp();
		const owner = await createUser("import");
		const server = await createGameServer(owner.id);
		const id = server._id.toString();
		let state = "running";
		const worlds = {
			active: "world",
			layout: "java-split",
			worlds: [],
		};
		const agent = new FakeAgent(deps.hub, id, {
			features: ["worlds"],
			handlers: {
				"config.apply": () => ({ ok: true }),
				"power.start": () => {
					state = "running";
					return { ok: true };
				},
				"power.stop": () => {
					state = "stopped";
					return { ok: true };
				},
				"status.get": () => ({ config: null, state, stats: null }),
				"world.import": () => {
					if (state === "running") {
						throw new AgentRpcFailure("busy");
					}
					return worlds;
				},
			},
		});
		await agent.connect();
		const response = await request(
			owner,
			"POST",
			`/api/servers/${id}/worlds/import`,
			{ activate: false, backup: false, name: "lobby", path: "uploads/l.zip" }
		);
		expect(response.status).toBe(200);
		const methods = agent.calls.map((c) => c.method);
		expect(methods.indexOf("power.stop")).toBeLessThan(
			methods.indexOf("world.import")
		);
		expect(methods.indexOf("power.start")).toBeGreaterThan(
			methods.indexOf("world.import")
		);
		expect(state).toBe("running");
	});

	itMongo("a version change offline never skips its backup", async () => {
		const versionsFetch = (async () =>
			Response.json({
				versions: { "26.3": ["26.3"] },
			})) as unknown as typeof fetch;
		const { request } = createTestApp({ fetch: versionsFetch });
		const owner = await createUser("asleep");
		const server = await createGameServer(owner.id, {
			lastRunVersion: "26.3",
			status: "hibernated",
		});
		const id = server._id.toString();
		const refused = await request(owner, "POST", `/api/servers/${id}/version`, {
			type: "PAPER",
			version: "26.3",
		});
		expect(refused.status).toBe(409);
		expect((await errorOf(refused)).code).toBe("agent_offline");
		const unchanged = (await GameServer.findById(id).lean())?.variables as
			| Record<string, string>
			| undefined;
		expect(unchanged?.VERSION).toBeUndefined();
		const skipped = await request(owner, "POST", `/api/servers/${id}/version`, {
			backup: false,
			type: "PAPER",
			version: "26.3",
		});
		expect(skipped.status).toBe(200);
		expect(await json(skipped)).toMatchObject({ backupId: null });
	});
});

describe("fleet rollout races", () => {
	itMongo(
		"a halt during a step wins and leaves no queued rollout job",
		async () => {
			const { deps } = createTestApp({ config: { agentBuildId: "new" } });
			const customer = await createUser("fleet-race");
			for (let index = 0; index < 3; index += 1) {
				await createGameServer(customer.id, {
					agent: {
						buildId: "old",
						connectedAt: new Date(),
						egress: "active",
						egressCheckedAt: null,
						features: [],
						hostname: "vm",
						protocolVersion: 1,
						version: "t",
					},
					agentConnected: true,
					slug: `mc-race${index}`,
				});
			}
			const enqueue = deps.queue.enqueue.bind(deps.queue);
			let halted = false;
			deps.queue.enqueue = async (serverId, action, options = {}) => {
				if (!halted && options.rolloutId) {
					halted = true;
					await deps.fleet.halt(options.rolloutId.toString());
				}
				return await enqueue(serverId, action, options);
			};
			const rollout = await deps.fleet.redeploy(
				{ batchIntervalSeconds: 0, batchSize: 3, canaryPercent: 0 },
				"ops"
			);
			expect(halted).toBe(true);
			expect(rollout.status).toBe("halted");
			const doc = await FleetRollout.findById(rollout.id).lean();
			expect(doc?.status).toBe("halted");
			expect(doc?.lockedUntil).toBeNull();
			expect(
				await ProvisionJob.countDocuments({
					rolloutId: doc?._id,
					status: "queued",
				})
			).toBe(0);
		}
	);

	itMongo(
		"a merged user job is counted; a server without a job waits for its build",
		async () => {
			const { deps } = createTestApp({ config: { agentBuildId: "new" } });
			const customer = await createUser("fleet-dedup");
			const agent = {
				buildId: "old",
				connectedAt: new Date(),
				egress: "active",
				egressCheckedAt: null,
				features: [],
				hostname: "vm",
				protocolVersion: 1,
				version: "t",
			};
			const merged = await createGameServer(customer.id, {
				agent,
				agentConnected: true,
				slug: "mc-merge01",
			});
			const failing = await createGameServer(customer.id, {
				agent,
				agentConnected: true,
				slug: "mc-fail001",
			});
			const userJob = await deps.queue.enqueue(
				merged._id.toString(),
				"redeploy"
			);
			const enqueue = deps.queue.enqueue.bind(deps.queue);
			deps.queue.enqueue = (serverId, action, options = {}) =>
				serverId === failing._id.toString() && options.rolloutId
					? Promise.reject(new Error("mongo blip"))
					: enqueue(serverId, action, options);
			const start = new Date();
			const rollout = await deps.fleet.redeploy(
				{
					batchIntervalSeconds: 0,
					batchSize: 2,
					canaryPercent: 0,
					maxFailurePercent: 100,
				},
				"ops"
			);
			const tagged = await ProvisionJob.findById(userJob._id).lean();
			expect(tagged?.rolloutId?.toString()).toBe(rollout.id);
			await deps.fleet.tick(new Date(start.getTime() + 60_000));
			let doc = await FleetRollout.findById(rollout.id).lean();
			expect(doc?.batches[0]).toMatchObject({ status: "running" });
			await ProvisionJob.updateOne(
				{ _id: userJob._id },
				{ $set: { finishedAt: new Date(), status: "succeeded" } }
			);
			await GameServer.updateOne(
				{ _id: merged._id },
				{ $set: { "agent.buildId": "new" } }
			);
			await deps.fleet.tick(new Date(start.getTime() + 11 * 60_000));
			doc = await FleetRollout.findById(rollout.id).lean();
			expect(doc?.batches[0]).toMatchObject({
				failed: 1,
				status: "failed",
				succeeded: 1,
			});
		}
	);
});

describe("offsite copies", () => {
	const s3 = new S3Stub();
	afterAll(() => s3.stop());

	const local = (id: string): Backup => ({
		createdAt: Date.now(),
		id,
		name: `Backup ${id}`,
		sizeBytes: 4,
		status: "ready",
	});

	itMongo(
		"a failed scheduled copy keeps the schedule's older copies",
		async () => {
			const config = s3.start();
			const { deps, request } = createTestApp({ config: { backupS3: config } });
			const owner = await createUser("rotate");
			const server = await createGameServer(owner.id);
			const id = server._id.toString();
			const agent = new FakeAgent(deps.hub, id, {
				features: ["offsite-backups"],
				handlers: {
					"backup.list": () => ({ backups: [local("fresh")] }),
					"backup.upload": () => {
						throw new AgentRpcFailure("internal", "connection lost");
					},
				},
			});
			await agent.connect();
			const { offsite } = await json<{ offsite: { slots: number } }>(
				await request(owner, "GET", `/api/servers/${id}/backups`)
			);
			const keys: string[] = [];
			for (let index = 0; index < offsite.slots; index += 1) {
				const key = `game-backups/${id}/old${index}.tar.gz`;
				s3.objects.set(key, new Uint8Array([1, 2, 3, 4]));
				keys.push(key);
				await BackupRecord.create({
					backupId: `old${index}`,
					location: "remote",
					name: `Old ${index}`,
					s3Key: key,
					scheduleId: "nightly",
					serverId: server._id,
					sizeBytes: 4,
					uploadedAt: new Date(Date.now() - (index + 1) * 86_400_000),
				});
			}
			await expect(
				deps.offsite.upload(id, "fresh", {
					reason: "schedule",
					scheduleId: "nightly",
				})
			).rejects.toBeDefined();
			expect(
				await BackupRecord.countDocuments({
					s3Key: { $ne: null },
					serverId: server._id,
					uploadedAt: { $ne: null },
				})
			).toBe(offsite.slots);
			for (const key of keys) {
				expect(s3.objects.has(key)).toBe(true);
			}
		}
	);

	itMongo(
		"busy records age for the sweep; already fetched is ready",
		async () => {
			const config = s3.start();
			const { deps } = createTestApp({ config: { backupS3: config } });
			const owner = await createUser("stuck");
			const server = await createGameServer(owner.id);
			const id = server._id.toString();
			const busySince = new Date(Date.now() - 30 * 3_600_000);
			await BackupRecord.create({
				backupId: "busy",
				name: "Busy",
				s3Key: `game-backups/${id}/busy.tar.gz`,
				serverId: server._id,
				sizeBytes: 4,
				status: "uploading",
				updatedAt: busySince,
				uploadId: "upload-1",
			});
			await deps.offsite.mirror(id, local("busy"));
			await deps.offsite.mirror(id, local("busy"));
			const mirrored = await BackupRecord.findOne({ backupId: "busy" }).lean();
			expect(mirrored?.status).toBe("uploading");
			expect(mirrored?.updatedAt.getTime()).toBe(busySince.getTime());
			await deps.offsite.sweep();
			const swept = await BackupRecord.findOne({ backupId: "busy" }).lean();
			expect(swept?.status).toBe("ready");
			expect(swept?.uploadId).toBeNull();

			const key = `game-backups/${id}/remote1.tar.gz`;
			s3.objects.set(key, new Uint8Array([1, 2, 3, 4]));
			await BackupRecord.create({
				backupId: "remote1",
				location: "remote",
				name: "Remote",
				s3Key: key,
				serverId: server._id,
				sizeBytes: 4,
				uploadedAt: new Date(),
			});
			const agent = new FakeAgent(deps.hub, id, {
				features: ["offsite-backups"],
				handlers: {
					"backup.fetch": () => {
						throw new AgentRpcFailure("already_exists");
					},
					"backup.restore": () => ({ ok: true }),
				},
			});
			await agent.connect();
			await deps.offsite.restore(server, "remote1");
			const fetched = await BackupRecord.findOne({
				backupId: "remote1",
			}).lean();
			expect(fetched).toMatchObject({ location: "both", status: "ready" });
		}
	);
});

describe("trial exhaustion recovery", () => {
	itMongo("a failed exhaustion hibernate is retried, throttled", async () => {
		const { deps } = createTestApp();
		const owner = await createUser("stuck-trial");
		const server = await createGameServer(owner.id, {
			desiredState: "hibernated",
			hetzner: { serverId: 123 },
			planId: "spark",
			status: "error",
			trial: {
				active: true,
				deletionWarnedAt: null,
				freeMinutesRemaining: 0,
				lastActiveAt: new Date(),
				meteredThrough: null,
				upgradePlanId: null,
			},
		});
		await TrialAccount.create({
			freeMinutesRemaining: 0,
			trialServerId: server._id.toString(),
			userId: owner.id,
		});
		const now = new Date();
		await deps.trial.meter(now);
		const hibernates = () =>
			ProvisionJob.countDocuments({
				action: "hibernate",
				serverId: server._id,
			});
		expect(await hibernates()).toBe(1);
		// The job failed again: no new one within the throttle window.
		await ProvisionJob.updateMany(
			{ serverId: server._id },
			{ $set: { finishedAt: new Date(), status: "failed" } }
		);
		await GameServer.updateOne(
			{ _id: server._id },
			{ $set: { status: "error" } }
		);
		await deps.trial.meter(new Date(now.getTime() + 60_000));
		expect(await hibernates()).toBe(1);
		await deps.trial.meter(new Date(now.getTime() + 16 * 60_000));
		expect(await hibernates()).toBe(2);
	});
});

describe("hardening helpers", () => {
	test("canonical email addresses fold tags, case and Gmail dots", () => {
		expect(canonicalEmail(" Jo.Doe+Promo@GMAIL.com ")).toBe("jodoe@gmail.com");
		expect(canonicalEmail("j.o.doe@googlemail.com")).toBe("jodoe@gmail.com");
		expect(canonicalEmail("first.last+x@example.com")).toBe(
			"first.last@example.com"
		);
		expect(canonicalEmail("+only@example.com")).toBe("+only@example.com");
		expect(canonicalEmail("not-an-email")).toBe("not-an-email");
	});

	test("trial networks: IPv4 address, IPv6 /64, nothing for loopback", () => {
		expect(trialNetworkPrefix("203.0.113.9")).toBe("203.0.113.9");
		expect(trialNetworkPrefix("::ffff:203.0.113.9")).toBe("203.0.113.9");
		expect(trialNetworkPrefix("2001:db8:1:2:3:4:5:6")).toBe(
			"2001:db8:1:2::/64"
		);
		expect(trialNetworkPrefix("2001:DB8:1:2::9")).toBe("2001:db8:1:2::/64");
		expect(trialNetworkPrefix("127.0.0.1")).toBeNull();
		expect(trialNetworkPrefix("")).toBeNull();
	});

	test("account actions need a session or an all-servers owner key", () => {
		expect(apiKeyHasAccountScope(null)).toBe(true);
		expect(apiKeyHasAccountScope(undefined)).toBe(true);
		expect(
			apiKeyHasAccountScope({
				ownerKey: true,
				serverIds: "*",
			})
		).toBe(true);
		expect(
			apiKeyHasAccountScope({
				ownerKey: false,
				serverIds: "*",
			})
		).toBe(false);
		expect(
			apiKeyHasAccountScope({
				ownerKey: true,
				serverIds: ["a"],
			})
		).toBe(false);
	});
});
