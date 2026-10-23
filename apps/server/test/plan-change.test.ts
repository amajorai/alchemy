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
import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import mongoose from "mongoose";

import { createGameServer, createTestApp, createUser } from "./helpers/app";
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
	calls.length = 0;
	polarFails = false;
	checkoutStatus = "open";
	if (mongo) {
		await Promise.all([
			GameServer.deleteMany({}),
			ProvisionJob.deleteMany({}),
			ActivityLog.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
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

const calls: { args: unknown; method: string }[] = [];
let polarFails = false;
let checkoutStatus = "open";
const polar = {
	checkouts: {
		create: (args: unknown) => {
			calls.push({ args, method: "checkouts.create" });
			return Promise.resolve({ id: "chk_new", url: "https://polar.test/new" });
		},
		get: (args: { id: string }) => {
			calls.push({ args, method: "checkouts.get" });
			return Promise.resolve({
				expiresAt: new Date(Date.now() + 3_600_000),
				id: args.id,
				status: checkoutStatus,
				url: `https://polar.test/${args.id}`,
			});
		},
	},
	subscriptions: {
		update: (args: unknown) => {
			calls.push({ args, method: "subscriptions.update" });
			return polarFails
				? Promise.reject(new Error("polar says no"))
				: Promise.resolve({});
		},
	},
} as unknown as PolarClient;

const PRODUCTS = {
	blaze: "prod_blaze",
	ember: "prod_ember",
	spark: "prod_spark",
};

function subscriptionApp() {
	return createTestApp({
		billingMode: "subscription",
		polar,
		products: PRODUCTS,
	});
}

const subscribed = (userId: string, fields: Record<string, unknown> = {}) =>
	createGameServer(userId, {
		billing: {
			currentPeriodEnd: new Date(Date.now() + 86_400_000),
			mode: "subscription",
			subscriptionId: "sub_1",
		},
		...fields,
	});

describe("plan change (mongo)", () => {
	itMongo(
		"running server: subscription moved, hibernate then wake queued",
		async () => {
			const t = subscriptionApp();
			const owner = await createUser("owner");
			const server = await subscribed(owner.id);
			const serverId = server._id.toString();
			const res = await t.request(
				owner,
				"POST",
				`/api/servers/${serverId}/plan`,
				{
					planId: "blaze",
				}
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				apply: string;
				billingUpdated: boolean;
				server: { pendingPlanId: string | null; planId: string };
			};
			expect(body.apply).toBe("hibernate_then_redeploy");
			expect(body.billingUpdated).toBe(true);
			expect(body.server.planId).toBe("blaze");
			expect(body.server.pendingPlanId).toBe("blaze");
			expect(
				calls.find((c) => c.method === "subscriptions.update")?.args
			).toEqual({
				id: "sub_1",
				subscriptionUpdate: { productId: "prod_blaze" },
			});
			const jobs = await ProvisionJob.find({ serverId: server._id })
				.sort({ createdAt: 1 })
				.lean()
				.exec();
			expect(jobs.map((j) => j.action)).toEqual(["hibernate", "wake"]);
			expect(jobs[1]?.context).toMatchObject({
				final: true,
				from: "ember",
				reason: "plan_change",
				to: "blaze",
			});
			// A second change is refused while the jobs are pending.
			const again = await t.request(
				owner,
				"POST",
				`/api/servers/${serverId}/plan`,
				{
					planId: "ember",
				}
			);
			expect(again.status).toBe(409);
		}
	);

	itMongo("validation: shrink, same plan, unsupported game", async () => {
		const t = subscriptionApp();
		const owner = await createUser("owner");
		const server = await subscribed(owner.id, { planId: "blaze" });
		const serverId = server._id.toString();
		const shrink = await t.request(
			owner,
			"POST",
			`/api/servers/${serverId}/plan`,
			{
				planId: "ember",
			}
		);
		expect(shrink.status).toBe(400);
		expect(await shrink.json()).toMatchObject({
			error: {
				code: "plan_change_invalid",
				details: { code: "volume_shrink" },
			},
		});
		const same = await t.request(
			owner,
			"POST",
			`/api/servers/${serverId}/plan`,
			{
				planId: "blaze",
			}
		);
		expect(
			((await same.json()) as { error: { details: { code: string } } }).error
				.details.code
		).toBe("same_plan");
		const cs2 = await subscribed(owner.id, { gameId: "cs2", planId: "blaze" });
		const tooSmall = await t.request(
			owner,
			"POST",
			`/api/servers/${cs2._id.toString()}/plan`,
			{ planId: "spark" }
		);
		expect(tooSmall.status).toBe(400);
		expect(calls.some((c) => c.method === "subscriptions.update")).toBe(false);
	});

	itMongo("Polar failure: 502 billing_failed and nothing changed", async () => {
		const t = subscriptionApp();
		polarFails = true;
		const owner = await createUser("owner");
		const server = await subscribed(owner.id);
		const res = await t.request(
			owner,
			"POST",
			`/api/servers/${server._id.toString()}/plan`,
			{ planId: "blaze" }
		);
		expect(res.status).toBe(502);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
			"billing_failed"
		);
		const fresh = await GameServer.findById(server._id).lean().exec();
		expect(fresh?.planId).toBe("ember");
		expect(await ProvisionJob.countDocuments({}).exec()).toBe(0);
	});

	itMongo(
		"hibernated server: immediate; Volume growth re-applies the stack",
		async () => {
			const t = createTestApp();
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id, {
				desiredState: "hibernated",
				planId: "spark",
				status: "hibernated",
			});
			const res = await t.request(
				owner,
				"POST",
				`/api/servers/${server._id.toString()}/plan`,
				{ planId: "ember" }
			);
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				apply: "immediate",
				billingUpdated: false,
				server: { pendingPlanId: "ember", planId: "ember" },
			});
			const jobs = await ProvisionJob.find({}).lean().exec();
			expect(jobs.map((j) => j.action)).toEqual(["hibernate"]);
		}
	);

	itMongo("members cannot change plans (billing is owner only)", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const member = await createUser("member");
		const server = await createGameServer(owner.id);
		await mongoose.connection.collection("server_member").insertOne({
			createdAt: new Date(),
			invitedBy: owner.id,
			permissions: ["settings", "power"],
			serverId: server._id,
			updatedAt: new Date(),
			userId: member.id,
		});
		const res = await t.request(
			member,
			"POST",
			`/api/servers/${server._id.toString()}/plan`,
			{ planId: "blaze" }
		);
		expect(res.status).toBe(403);
		await mongoose.connection.collection("server_member").deleteMany({});
	});
});

describe("checkout reopen (mongo)", () => {
	itMongo("reuses an open checkout, otherwise creates a new one", async () => {
		const t = subscriptionApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, {
			billing: { checkoutId: "chk_old", mode: "subscription" },
			status: "pending_payment",
		});
		const path = `/api/servers/${server._id.toString()}/checkout`;
		const open = await t.request(owner, "POST", path);
		expect(open.status).toBe(200);
		expect(((await open.json()) as { checkoutUrl: string }).checkoutUrl).toBe(
			"https://polar.test/chk_old"
		);
		checkoutStatus = "expired";
		const fresh = await t.request(owner, "POST", path);
		expect(((await fresh.json()) as { checkoutUrl: string }).checkoutUrl).toBe(
			"https://polar.test/new"
		);
		expect(
			(await GameServer.findById(server._id).lean().exec())?.billing.checkoutId
		).toBe("chk_new");
		const active = await createGameServer(owner.id);
		expect(
			(
				await t.request(
					owner,
					"POST",
					`/api/servers/${active._id.toString()}/checkout`
				)
			).status
		).toBe(409);
		const disabled = createTestApp();
		expect((await disabled.request(owner, "POST", path)).status).toBe(409);
	});
});
