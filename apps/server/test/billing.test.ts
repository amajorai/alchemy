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
import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";

import { BillingService } from "../src/billing/service";
import { USAGE_EVENT_NAME, UsageMeter } from "../src/billing/usage";
import { JobQueue } from "../src/provisioner/queue";
import { ServerBus } from "../src/realtime/bus";
import { ServerStore } from "../src/services/server-store";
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
			ProvisionJob.deleteMany({}),
			UsageRecord.deleteMany({}),
		]);
	}
});

const calls: { method: string; args: unknown }[] = [];
const fakePolar = {
	checkouts: {
		create: (args: unknown) => {
			calls.push({ args, method: "checkouts.create" });
			return Promise.resolve({
				id: "chk_1",
				url: "https://polar.test/checkout/chk_1",
			});
		},
	},
	events: {
		ingest: (args: unknown) => {
			calls.push({ args, method: "events.ingest" });
			return Promise.resolve({ inserted: 1 });
		},
	},
	subscriptions: {
		revoke: (args: unknown) => {
			calls.push({ args, method: "subscriptions.revoke" });
			return Promise.resolve({});
		},
	},
} as unknown as PolarClient;

function makeBilling() {
	const store = new ServerStore(new ServerBus(), { dnsZone: null });
	const queue = new JobQueue();
	const billing = new BillingService({
		mode: "subscription",
		polar: fakePolar,
		products: { ember: "prod_ember" },
		queue,
		store,
		successUrl: "https://app.test/success?checkout_id={CHECKOUT_ID}",
	});
	return { billing, queue };
}

function pendingServer(fields: Record<string, unknown> = {}) {
	return GameServer.create({
		billing: { mode: "subscription" },
		gameId: "minecraft-java",
		location: "nbg1",
		name: "Paid server",
		planId: "ember",
		slug: `mc-${Math.random().toString(36).slice(2, 10)}`,
		status: "pending_payment",
		userId: "user-9",
		...fields,
	});
}

const itMongo = (name: string, fn: () => Promise<void>) =>
	test(name, async () => {
		if (!mongo) {
			return;
		}
		await fn();
	}, 60_000);

describe("billing (mongo)", () => {
	itMongo(
		"creates a checkout with the plan product and server metadata",
		async () => {
			calls.length = 0;
			const { billing } = makeBilling();
			const server = await pendingServer();
			const checkout = await billing.createCheckout(server, {
				email: "a@b.c",
				id: "user-9",
				name: "A",
			});
			expect(checkout.url).toBe("https://polar.test/checkout/chk_1");
			const args = calls[0]?.args as Record<string, unknown>;
			expect(args.products).toEqual(["prod_ember"]);
			expect(args.externalCustomerId).toBe("user-9");
			expect(args.metadata).toMatchObject({ serverId: server._id.toString() });
			expect(String(args.successUrl)).toBe(
				`https://app.test/success?checkout_id={CHECKOUT_ID}&serverId=${server._id.toString()}`
			);
		}
	);

	itMongo(
		"order.paid queues exactly one deploy; revoke suspends; renewal wakes",
		async () => {
			const { billing } = makeBilling();
			const handlers = billing.webhookHandlers();
			const server = await pendingServer();
			const serverId = server._id.toString();
			const order = {
				data: {
					checkoutId: "chk_1",
					customerId: "cus_1",
					metadata: { serverId },
					subscription: {
						currentPeriodEnd: new Date("2030-01-01"),
						metadata: { serverId },
					},
					subscriptionId: "sub_1",
				},
			};
			await handlers.onOrderPaid?.(order as never);
			await handlers.onOrderPaid?.(order as never);
			await handlers.onSubscriptionActive?.({
				data: {
					checkoutId: "chk_1",
					currentPeriodEnd: new Date("2030-01-01"),
					customerId: "cus_1",
					id: "sub_1",
					metadata: {},
				},
			} as never);
			let fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.status).toBe("queued");
			expect(fresh?.billing.subscriptionId).toBe("sub_1");
			expect(fresh?.billing.polarCustomerId).toBe("cus_1");
			expect(fresh?.billing.currentPeriodEnd?.toISOString()).toBe(
				"2030-01-01T00:00:00.000Z"
			);
			expect(
				(await ProvisionJob.find({ serverId: server._id }).lean()).map(
					(j) => j.action
				)
			).toEqual(["deploy"]);

			// Pretend it got deployed, then the subscription is revoked (lookup by subscription id).
			await GameServer.updateOne(
				{ _id: serverId },
				{ $set: { status: "active" } }
			);
			await ProvisionJob.updateMany({}, { $set: { status: "succeeded" } });
			await handlers.onSubscriptionRevoked?.({
				data: { id: "sub_1", metadata: {} },
			} as never);
			fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.suspendedAt).toBeInstanceOf(Date);
			expect(fresh?.desiredState).toBe("hibernated");
			expect(
				await ProvisionJob.exists({ action: "hibernate", status: "queued" })
			).not.toBeNull();

			// Hibernation finished as "suspended"; a new payment lifts it and wakes.
			await GameServer.updateOne(
				{ _id: serverId },
				{ $set: { status: "suspended" } }
			);
			await ProvisionJob.updateMany({}, { $set: { status: "succeeded" } });
			await handlers.onSubscriptionUpdated?.({
				data: {
					currentPeriodEnd: new Date("2030-02-01"),
					customerId: "cus_1",
					id: "sub_1",
					metadata: { serverId },
					status: "active",
				},
			} as never);
			fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.suspendedAt).toBeNull();
			expect(fresh?.status).toBe("hibernated");
			expect(
				await ProvisionJob.exists({ action: "wake", status: "queued" })
			).not.toBeNull();
		}
	);

	itMongo("delete revokes the subscription", async () => {
		calls.length = 0;
		const { billing } = makeBilling();
		const server = await pendingServer({
			billing: { mode: "subscription", subscriptionId: "sub_9" },
		});
		await billing.cancel(server);
		expect(calls).toEqual([
			{ args: { id: "sub_9" }, method: "subscriptions.revoke" },
		]);
	});

	itMongo(
		"usage meter ingests runtime events and records minutes",
		async () => {
			calls.length = 0;
			await pendingServer({ billing: { mode: "usage" }, status: "active" });
			await pendingServer({ billing: { mode: "usage" }, status: "hibernated" });
			await pendingServer({
				billing: { mode: "usage" },
				status: "pending_payment",
			});
			const meter = new UsageMeter(fakePolar);
			const sent = await meter.tick(new Date(Date.now() + 5 * 60_000));
			expect(sent).toBe(2);
			const ingest = calls[0] as {
				args: { events: { name: string; metadata: { state: string } }[] };
			};
			const { events } = ingest.args;
			expect(events.every((e) => e.name === USAGE_EVENT_NAME)).toBe(true);
			expect(events.map((e) => e.metadata.state).sort()).toEqual([
				"hibernated",
				"running",
			]);
			const records = await UsageRecord.find().lean();
			expect(records).toHaveLength(2);
			expect(
				records.reduce(
					(sum, r) => sum + r.minutesRunning + r.minutesHibernated,
					0
				)
			).toBe(10);
			expect(records.every((r) => r.reportedAt instanceof Date)).toBe(true);
		}
	);
});
