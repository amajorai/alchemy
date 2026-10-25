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
import { AccountDeletion } from "@alchemy/db/models/account-deletion.model";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { ServerInvite } from "@alchemy/db/models/server-invite.model";
import { TrialAccount } from "@alchemy/db/models/trial-account.model";
import { TrialClaim } from "@alchemy/db/models/trial-claim.model";
import { WaitlistEntry } from "@alchemy/db/models/waitlist-entry.model";
import { WakerNode } from "@alchemy/db/models/waker-node.model";
import { WAITLIST_MAX_AGE_DAYS } from "@alchemy/shared/availability";
import {
	WAKER_API_PREFIX,
	WAKER_HEADERS,
	WAKER_STALE_AFTER_MS,
} from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import mongoose from "mongoose";

import { vmRoundUpMinutes } from "../src/billing/usage";
import { migrateTrialAllowance } from "../src/migrations/trial-allowance";
import { LocalDriver } from "../src/provisioner/drivers/local";
import { IDLE_HIBERNATE_REASON } from "../src/provisioner/queue";
import { vmLifetimeFields } from "../src/provisioner/worker";
import { validChannelTarget } from "../src/routes/notifications";
import {
	PURGED_USER_ID,
	purgeDueAccountDeletions,
	TEARDOWN_RETRY_MS,
} from "../src/services/account-deletion";
import { GameFirewallResolver } from "../src/services/game-firewalls";
import { retryPendingTrialUpgrades } from "../src/services/plan-change";
import { needsFreshSession } from "../src/services/session";
import { purgeNotifiedWaitlist } from "../src/services/waitlist";
import { createGameServer, createTestApp, createUser } from "./helpers/app";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";

const MINUTE = 60_000;
const DAY = 86_400_000;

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
			AccountDeletion.deleteMany({}),
			ActivityLog.deleteMany({}),
			GameServer.deleteMany({}),
			ProvisionJob.deleteMany({}),
			ServerInvite.deleteMany({}),
			TrialAccount.deleteMany({}),
			TrialClaim.deleteMany({}),
			WaitlistEntry.deleteMany({}),
			WakerNode.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;

const errorOf = async (response: Response) =>
	(await json<{ error: { code: string } }>(response)).error;

const TRIAL_INPUT = {
	acceptEula: true,
	gameId: "minecraft-java",
	location: "fsn1",
	name: "Free one",
	planId: "spark",
	trial: true,
};

describe("v5 fixes: VM round-ups (H3)", () => {
	const created = new Date("2030-01-01T10:00:00Z");
	const server = {
		_id: { toString: () => "srv" },
		billing: { mode: "usage" },
		planId: "colossus",
		userId: "u1",
		vmCreatedAt: created,
	} as unknown as Parameters<typeof vmLifetimeFields>[1];
	const at = (minutes: number) =>
		new Date(created.getTime() + minutes * MINUTE);

	test("a plan-change hibernate bills the round-up at the old plan", () => {
		const changed = vmLifetimeFields(
			{
				action: "hibernate",
				context: { from: "spark", reason: "plan_change", to: "colossus" },
				scope: null,
				startedAt: at(5),
			},
			server,
			at(6)
		);
		expect(changed.roundUp?.planId).toBe("spark");
		const plain = vmLifetimeFields(
			{ action: "hibernate", scope: null, startedAt: at(5) },
			server,
			at(6)
		);
		expect(plain.roundUp?.planId).toBe("colossus");
	});

	test("an idle hibernate decided at minute 55 is billed one hour", () => {
		const idle = vmLifetimeFields(
			{
				action: "hibernate",
				context: { reason: IDLE_HIBERNATE_REASON },
				createdAt: at(55),
				scope: null,
				startedAt: at(56),
			},
			server,
			at(62)
		);
		expect(idle.roundUp?.endedAt).toEqual(at(60));
		expect(vmRoundUpMinutes(idle.roundUp as never)).toBe(0);
		// A manual hibernate that finishes at minute 62 still bills 2 hours.
		const manual = vmLifetimeFields(
			{
				action: "hibernate",
				createdAt: at(55),
				scope: null,
				startedAt: at(56),
			},
			server,
			at(62)
		);
		expect(manual.roundUp?.endedAt).toEqual(at(62));
		expect(62 + vmRoundUpMinutes(manual.roundUp as never)).toBe(120);
	});
});

describe("v5 fixes: small seams", () => {
	test("account deletion needs a fresh session", () => {
		expect(needsFreshSession("POST", "/api/account/deletion")).toBe(true);
		expect(needsFreshSession("GET", "/api/account/deletion")).toBe(false);
		// v6: persistent credentials are never minted from a cached session.
		expect(needsFreshSession("POST", "/api/account/api-keys")).toBe(true);
		expect(needsFreshSession("POST", "/api/account/api-keys/")).toBe(true);
		expect(needsFreshSession("PATCH", "/api/account/api-keys/k_1")).toBe(true);
		expect(needsFreshSession("POST", "/api/account/sftp")).toBe(true);
		expect(needsFreshSession("POST", "/api/ws-ticket")).toBe(true);
		expect(needsFreshSession("GET", "/api/account/api-keys")).toBe(false);
		expect(needsFreshSession("GET", "/api/account/sftp")).toBe(false);
	});

	test("a shared Firewall lookup without a cache throws", async () => {
		const resolver = new GameFirewallResolver({
			configured: null,
			lookup: () => Promise.reject(new Error("429")),
		});
		await expect(resolver.idFor("minecraft-java")).rejects.toThrow(
			"Hetzner shared game Firewall lookup failed"
		);
	});

	test("http webhooks only with NOTIFY_ALLOW_PRIVATE_HOSTS", () => {
		expect(validChannelTarget("webhook", "http://127.0.0.1/h", false)).toBe(
			false
		);
		expect(validChannelTarget("webhook", "http://127.0.0.1/h", true)).toBe(
			true
		);
		expect(validChannelTarget("discord", "http://127.0.0.1/h", true)).toBe(
			false
		);
		expect(validChannelTarget("webhook", "https://example.com/h", false)).toBe(
			true
		);
	});

	test("the local driver honours LOCAL_DATA_ROOT", () => {
		const options = { controlPlaneUrl: "http://x", repoRoot: "/repo" };
		expect(new LocalDriver(options).dirs("abc").base).toBe(
			"/repo/.alchemy-local/abc"
		);
		expect(
			new LocalDriver({ ...options, dataRoot: "/data" }).dirs("abc").state
		).toBe("/data/abc/state");
	});
});

describe("v5 fixes: paid trial upgrades", () => {
	const polar = {
		checkouts: {
			create: () =>
				Promise.resolve({ id: "chk_up", url: "https://polar.test/chk_up" }),
		},
	} as unknown as PolarClient;
	const usageApp = () =>
		createTestApp({
			billingMode: "usage",
			polar,
			products: { ember: "prod_ember", spark: "prod_spark" },
		});

	itMongo(
		"upgrading a Spark trial to Spark is refused before checkout",
		async () => {
			const { deps, request } = usageApp();
			const owner = await createUser("same-plan");
			const { server } = await json<{ server: { id: string } }>(
				await request(owner, "POST", "/api/servers", TRIAL_INPUT)
			);
			await deps.queue.cancelQueued(server.id, "test");
			const response = await request(
				owner,
				"POST",
				`/api/servers/${server.id}/plan`,
				{ planId: "spark" }
			);
			expect(response.status).toBe(400);
			expect((await errorOf(response)).code).toBe("plan_change_invalid");
			const fresh = await GameServer.findById(server.id).lean();
			expect(fresh?.trial?.active).toBe(true);
			expect(fresh?.trial?.upgradePlanId ?? null).toBeNull();
			expect(fresh?.billing.checkoutId ?? null).toBeNull();
		}
	);

	itMongo(
		"a payment while the server is waking switches billing and retries the plan",
		async () => {
			const { deps, request } = usageApp();
			const owner = await createUser("waking-upgrade");
			const { server } = await json<{ server: { id: string } }>(
				await request(owner, "POST", "/api/servers", TRIAL_INPUT)
			);
			await deps.queue.cancelQueued(server.id, "test");
			await GameServer.updateOne(
				{ _id: server.id },
				{ $set: { status: "hibernated" } }
			);
			expect(
				(
					await request(owner, "POST", `/api/servers/${server.id}/plan`, {
						planId: "ember",
					})
				).status
			).toBe(402);
			// The owner woke it meanwhile; a hibernate job is pending too.
			await GameServer.updateOne(
				{ _id: server.id },
				{ $set: { status: "waking" } }
			);
			await deps.queue.enqueue(server.id, "hibernate");
			await deps.billing.webhookHandlers().onOrderPaid?.({
				data: {
					checkoutId: "chk_up",
					customer: { externalId: owner.id },
					customerId: "cus_up",
					metadata: { serverId: server.id },
					productId: "prod_ember",
					subscription: null,
					subscriptionId: null,
				},
			} as never);
			const paid = await GameServer.findById(server.id).lean();
			expect(paid?.trial).toBeNull();
			expect(paid?.billing.mode).toBe("usage");
			expect(paid?.billing.meteredThrough).not.toBeNull();
			expect(paid?.planId).toBe("spark");
			expect(paid?.billing.pendingUpgradePlanId).toBe("ember");

			// Still blocked: nothing changes.
			expect(await retryPendingTrialUpgrades(deps)).toBe(0);
			await ProvisionJob.deleteMany({ serverId: server.id });
			await GameServer.updateOne(
				{ _id: server.id },
				{ $set: { status: "hibernated" } }
			);
			expect(await retryPendingTrialUpgrades(deps)).toBe(1);
			const applied = await GameServer.findById(server.id).lean();
			expect(applied?.planId).toBe("ember");
			expect(applied?.billing.pendingUpgradePlanId ?? null).toBeNull();
			expect(applied?.billing.mode).toBe("usage");
		}
	);
});

describe("v5 fixes: subscription Static IP at create", () => {
	itMongo(
		"the add-on is pending after a plan-only checkout, then bought on its own",
		async () => {
			const checkouts: { products: string[] }[] = [];
			const polar = {
				checkouts: {
					create: (args: { products: string[] }) => {
						checkouts.push(args);
						return Promise.resolve({
							id: `chk_${checkouts.length}`,
							url: `https://polar.test/${checkouts.length}`,
						});
					},
				},
			} as unknown as PolarClient;
			const { deps, request } = createTestApp({
				billingMode: "subscription",
				polar,
				products: { spark: "prod_spark", "static-ip": "prod_ip" },
			});
			const owner = await createUser("sub-create-ip");
			const created = await request(owner, "POST", "/api/servers", {
				acceptEula: true,
				gameId: "minecraft-java",
				location: "fsn1",
				name: "Paid",
				planId: "spark",
				staticIp: true,
			});
			expect(created.status).toBe(201);
			const body = await json<{
				server: { id: string; staticIp: boolean; staticIpPending?: boolean };
			}>(created);
			expect(body.server.staticIp).toBe(false);
			expect(body.server.staticIpPending).toBe(true);
			expect(checkouts.map((c) => c.products)).toEqual([["prod_spark"]]);

			const patch = await request(
				owner,
				"PATCH",
				`/api/servers/${body.server.id}`,
				{ staticIp: true }
			);
			expect(patch.status).toBe(402);
			expect((await errorOf(patch)).code).toBe("checkout_required");
			expect(checkouts.at(-1)?.products).toEqual(["prod_ip"]);

			await deps.billing.webhookHandlers().onSubscriptionActive?.({
				data: {
					checkoutId: "chk_2",
					currentPeriodEnd: new Date("2030-01-01"),
					customer: { externalId: owner.id },
					customerId: "cus_1",
					id: "sub_ip",
					metadata: { serverId: body.server.id },
					productId: "prod_ip",
				},
			} as never);
			const fresh = await GameServer.findById(body.server.id).lean();
			expect(fresh?.staticIp).toBe(true);
			expect(fresh?.billing.staticIpRequested).toBe(false);
			expect(fresh?.billing.staticIpSubscriptionId).toBe("sub_ip");
			const dto = await json<{ staticIpPending?: boolean }>(
				await request(owner, "GET", `/api/servers/${body.server.id}`)
			);
			expect(dto.staticIpPending).toBeUndefined();
		}
	);
});

describe("v5 fixes: account deletion", () => {
	const later = () => new Date(Date.now() + 30 * DAY);

	itMongo("a teardown that threw is retried on the next sweep", async () => {
		const { deps, request } = createTestApp();
		const owner = await createUser("teardown");
		const server = await createGameServer(owner.id, { status: "active" });
		const original = deps.queue.cancelQueued.bind(deps.queue);
		deps.queue.cancelQueued = () => Promise.reject(new Error("mongo blip"));
		const scheduled = await request(owner, "POST", "/api/account/deletion", {
			confirmEmail: owner.email,
		});
		deps.queue.cancelQueued = original;
		expect(scheduled.status).toBe(200);
		expect(await ProvisionJob.countDocuments({ action: "destroy" })).toBe(0);
		expect((await GameServer.findById(server._id).lean())?.status).toBe(
			"active"
		);
		// Not due yet, but the sweep retries the teardown.
		expect(await purgeDueAccountDeletions(deps)).toBe(0);
		expect(
			await ProvisionJob.countDocuments({
				action: "destroy",
				serverId: server._id,
			})
		).toBe(1);
		expect((await GameServer.findById(server._id).lean())?.status).toBe(
			"deleting"
		);
	});

	itMongo("a failed destroy is re-queued after the retry delay", async () => {
		const { deps } = createTestApp();
		const owner = await createUser("failed-destroy");
		const server = await createGameServer(owner.id, {
			desiredState: "deleted",
			status: "error",
		});
		await AccountDeletion.create({
			email: owner.email,
			purgeAt: later(),
			requestedAt: new Date(),
			userId: owner.id,
		});
		// Just failed: left alone for now.
		expect(await purgeDueAccountDeletions(deps)).toBe(0);
		expect(await ProvisionJob.countDocuments({ action: "destroy" })).toBe(0);
		await GameServer.collection.updateOne(
			{ _id: server._id },
			{ $set: { updatedAt: new Date(Date.now() - TEARDOWN_RETRY_MS - MINUTE) } }
		);
		await purgeDueAccountDeletions(deps);
		expect(
			await ProvisionJob.countDocuments({
				action: "destroy",
				serverId: server._id,
			})
		).toBe(1);
	});

	itMongo(
		"the purge deletes the Polar customer first and erases email and IP",
		async () => {
			let deleteResult: "ok" | "404" | "500" = "500";
			const deleted: unknown[] = [];
			const polar = {
				customers: {
					deleteExternal: (args: unknown) => {
						deleted.push(args);
						if (deleteResult === "ok") {
							return Promise.resolve();
						}
						return Promise.reject(
							Object.assign(new Error("polar"), {
								statusCode: deleteResult === "404" ? 404 : 500,
							})
						);
					},
				},
			} as unknown as PolarClient;
			const { deps } = createTestApp({ billingMode: "usage", polar });
			const leaving = await createUser("bob", { email: "bob@x.test" });
			const friend = await createUser("friend");
			const friendServer = await createGameServer(friend.id);
			const friendServerId = friendServer._id;
			await ServerInvite.create({
				acceptedAt: new Date(),
				acceptedBy: leaving.id,
				email: "bob@x.test",
				expiresAt: new Date(Date.now() + DAY),
				invitedBy: friend.id,
				serverId: friendServerId,
				status: "accepted",
				tokenHash: "h1",
			});
			await ActivityLog.create([
				{
					message: "SFTP login (read/write) from 198.51.100.7",
					metadata: { remoteIp: "198.51.100.7", write: true },
					serverId: friendServerId,
					type: "sftp.login",
					userId: leaving.id,
				},
				{
					message: "Invited Bob@X.test",
					metadata: {},
					serverId: friendServerId,
					type: "members.invited",
					userId: friend.id,
				},
				{
					message: "Updated permissions of a member",
					metadata: { memberUserId: leaving.id },
					serverId: friendServerId,
					type: "members.updated",
					userId: friend.id,
				},
			]);
			await AccountDeletion.create({
				email: "bob@x.test",
				purgeAt: new Date(Date.now() - MINUTE),
				reason: "bye",
				requestedAt: new Date(Date.now() - 15 * DAY),
				userId: leaving.id,
			});
			const userDoc = { _id: new mongoose.Types.ObjectId(leaving.id) };

			// Polar fails: nothing is deleted, the purge is retried later.
			expect(await purgeDueAccountDeletions(deps)).toBe(0);
			expect(deleted).toEqual([{ anonymize: true, externalId: leaving.id }]);
			expect(
				await mongoose.connection.collection("user").countDocuments(userDoc)
			).toBe(1);
			expect(
				await AccountDeletion.countDocuments({ status: "scheduled" })
			).toBe(1);

			deleteResult = "404";
			expect(await purgeDueAccountDeletions(deps)).toBe(1);
			expect(
				await mongoose.connection.collection("user").countDocuments(userDoc)
			).toBe(0);
			expect(await ServerInvite.countDocuments({})).toBe(0);
			const entries = await ActivityLog.find({
				serverId: friendServerId,
			}).lean();
			const dump = JSON.stringify(entries).toLowerCase();
			expect(dump).not.toContain("bob@x.test");
			expect(dump).not.toContain("198.51.100.7");
			expect(dump).not.toContain(leaving.id);
			const record = await AccountDeletion.findOne({ status: "purged" }).lean();
			expect(record?.userId).toBe(PURGED_USER_ID);
			expect(record?.email).toBeNull();
		}
	);
});

describe("v5 fixes: retention and migrations", () => {
	itMongo("pre-v5 trial balances are clamped to 12 hours once", async () => {
		await TrialAccount.create([
			{ freeMinutesRemaining: 1200, trialServerId: null, userId: "a" },
			{ freeMinutesRemaining: 1200, trialServerId: "srv", userId: "b" },
			{ freeMinutesRemaining: 300, trialServerId: null, userId: "c" },
		]);
		expect(await migrateTrialAllowance()).toBe(1);
		const byUser = new Map(
			(await TrialAccount.find({}).lean()).map((a) => [
				a.userId,
				a.freeMinutesRemaining,
			])
		);
		expect(Object.fromEntries(byUser)).toEqual({ a: 720, b: 1200, c: 300 });
		expect(await migrateTrialAllowance()).toBe(0);
	});

	itMongo("unrenewed waitlist entries expire after a year", async () => {
		const now = new Date();
		await WaitlistEntry.create([
			{ email: "old@x.test", location: "ash", reason: "region_coming_soon" },
			{ email: "new@x.test", location: "ash", reason: "region_coming_soon" },
			{
				email: "told@x.test",
				location: "ash",
				notifiedAt: new Date(now.getTime() - 91 * DAY),
				reason: "region_coming_soon",
			},
		]);
		await WaitlistEntry.collection.updateOne(
			{ email: "old@x.test" },
			{
				$set: {
					updatedAt: new Date(
						now.getTime() - (WAITLIST_MAX_AGE_DAYS + 1) * DAY
					),
				},
			}
		);
		expect(await purgeNotifiedWaitlist(now)).toBe(2);
		expect(
			(await WaitlistEntry.find({}).lean()).map((entry) => entry.email)
		).toEqual(["new@x.test"]);
	});
});

describe("v5 fixes: EULA and wakers", () => {
	itMongo(
		"a legacy server needs the EULA before a modpack install",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("modpack-eula");
			const server = await createGameServer(owner.id);
			await GameServer.updateOne({ _id: server._id }, { $unset: { eula: "" } });
			const response = await request(
				owner,
				"POST",
				`/api/servers/${server._id.toString()}/modpacks/install`,
				{ projectId: "x", source: "modrinth" }
			);
			expect(response.status).toBe(409);
			expect((await errorOf(response)).code).toBe("eula_required");
		}
	);

	itMongo("a replaced waker re-points the whole network zone", async () => {
		const token = "w".repeat(40);
		const { request } = createTestApp({ config: { wakerToken: token } });
		const base = {
			autoWake: { enabled: true },
			desiredState: "hibernated",
			ipv4: "203.0.113.40",
			status: "hibernated",
		};
		const stranded = await createGameServer("owner", {
			...base,
			location: "fsn1",
			wakerServerId: "4242",
		});
		const kept = await createGameServer("owner", {
			...base,
			ipv4: "203.0.113.41",
			location: "fsn1",
			wakerServerId: "7777",
		});
		await WakerNode.create([
			// The replaced VM stopped calling in (a fresh one keeps the node).
			{
				hetznerServerId: "4242",
				lastSeenAt: new Date(Date.now() - WAKER_STALE_AFTER_MS - 1000),
				location: "nbg1",
			},
			{ hetznerServerId: "7777", lastSeenAt: new Date(), location: "fsn1" },
		]);
		const headers = {
			authorization: `Bearer ${wakerNodeToken(token, "nbg1", "5000")}`,
			[WAKER_HEADERS.location]: "nbg1",
			[WAKER_HEADERS.serverId]: "5000",
			[WAKER_HEADERS.version]: "test",
		};
		const response = await request(
			null,
			"GET",
			`${WAKER_API_PREFIX}/assignments`,
			undefined,
			headers
		);
		expect(response.status).toBe(200);
		let jobs: { serverId: unknown }[] = [];
		for (let i = 0; i < 50 && jobs.length === 0; i += 1) {
			await Bun.sleep(20);
			jobs = await ProvisionJob.find({ action: "hibernate" }).lean();
		}
		expect(jobs.map((job) => String(job.serverId))).toEqual([
			stranded._id.toString(),
		]);
		expect(await ProvisionJob.countDocuments({ serverId: kept._id })).toBe(0);
	});
});
