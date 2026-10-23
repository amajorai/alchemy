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
let liveStatus = "active";
let failIngest = false;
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
			if (failIngest) {
				return Promise.reject(new Error("polar down"));
			}
			calls.push({ args, method: "events.ingest" });
			return Promise.resolve({ inserted: 1 });
		},
	},
	subscriptions: {
		get: (args: { id: string }) => {
			calls.push({ args, method: "subscriptions.get" });
			return Promise.resolve({ id: args.id, status: liveStatus });
		},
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
					customer: { externalId: "user-9" },
					customerId: "cus_1",
					metadata: { serverId },
					productId: "prod_ember",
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
					customer: { externalId: "user-9" },
					customerId: "cus_1",
					id: "sub_1",
					metadata: {},
					productId: "prod_ember",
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
					customer: { externalId: "user-9" },
					customerId: "cus_1",
					id: "sub_1",
					metadata: { serverId },
					productId: "prod_ember",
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

	itMongo(
		"ignores payments for the wrong product, customer or subscription",
		async () => {
			const { billing } = makeBilling();
			const handlers = billing.webhookHandlers();
			const server = await pendingServer({
				billing: { checkoutId: "chk_1", mode: "subscription" },
			});
			const serverId = server._id.toString();
			const paid = (data: Record<string, unknown>) =>
				handlers.onOrderPaid?.({
					data: {
						checkoutId: "chk_1",
						customer: { externalId: "user-9" },
						customerId: "cus_1",
						metadata: { serverId },
						productId: "prod_ember",
						subscriptionId: "sub_1",
						...data,
					},
				} as never);
			await paid({ productId: "prod_cheap" });
			await paid({ customer: { externalId: "attacker" } });
			await paid({ checkoutId: "chk_other" });
			let fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.status).toBe("pending_payment");
			expect(fresh?.billing.subscriptionId ?? null).toBeNull();

			// Once bound, a foreign subscription pointing at this server cannot suspend it.
			await paid({});
			await GameServer.updateOne(
				{ _id: serverId },
				{ $set: { status: "active" } }
			);
			await handlers.onSubscriptionRevoked?.({
				data: { id: "sub_attacker", metadata: { serverId } },
			} as never);
			fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.status).toBe("active");
			expect(fresh?.suspendedAt ?? null).toBeNull();
			expect(fresh?.billing.subscriptionId).toBe("sub_1");
		}
	);

	itMongo(
		"a stale active event does not lift a suspension after revoke",
		async () => {
			const { billing } = makeBilling();
			const handlers = billing.webhookHandlers();
			const server = await pendingServer({
				billing: { mode: "subscription", subscriptionId: "sub_1" },
				status: "suspended",
				suspendedAt: new Date(),
			});
			liveStatus = "canceled";
			try {
				await handlers.onSubscriptionUpdated?.({
					data: {
						currentPeriodEnd: new Date("2030-02-01"),
						customer: { externalId: "user-9" },
						customerId: "cus_1",
						id: "sub_1",
						metadata: { serverId: server._id.toString() },
						productId: "prod_ember",
						status: "active",
					},
				} as never);
			} finally {
				liveStatus = "active";
			}
			const fresh = await GameServer.findById(server._id).lean();
			expect(fresh?.suspendedAt).toBeInstanceOf(Date);
			expect(await ProvisionJob.exists({ action: "wake" })).toBeNull();
		}
	);

	itMongo(
		"payment for a server deleted before checkout completed revokes it",
		async () => {
			calls.length = 0;
			const { billing } = makeBilling();
			const handlers = billing.webhookHandlers();
			const server = await pendingServer({
				billing: { checkoutId: "chk_1", mode: "subscription" },
				deletedAt: new Date(),
				status: "deleted",
			});
			await handlers.onOrderPaid?.({
				data: {
					checkoutId: "chk_1",
					customer: { externalId: "user-9" },
					customerId: "cus_1",
					metadata: { serverId: server._id.toString() },
					productId: "prod_ember",
					subscriptionId: "sub_late",
				},
			} as never);
			expect(calls).toContainEqual({
				args: { id: "sub_late" },
				method: "subscriptions.revoke",
			});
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

	itMongo("usage meter retries minutes after a failed ingest", async () => {
		calls.length = 0;
		await pendingServer({ billing: { mode: "usage" }, status: "active" });
		const meter = new UsageMeter(fakePolar);
		const start = Date.now();
		failIngest = true;
		try {
			expect(await meter.tick(new Date(start + 5 * 60_000))).toBe(0);
		} finally {
			failIngest = false;
		}
		let record = await UsageRecord.findOne().lean();
		expect(record?.reportedAt ?? null).toBeNull();
		expect(record?.reportedMinutesRunning).toBe(0);

		expect(await meter.tick(new Date(start + 10 * 60_000))).toBe(1);
		const ingest = calls[0] as {
			args: { events: { externalId: string; metadata: { minutes: number } }[] };
		};
		expect(ingest.args.events[0]?.metadata.minutes).toBe(10);
		expect(ingest.args.events[0]?.externalId).toContain(":running:10");
		record = await UsageRecord.findOne().lean();
		expect(record?.reportedMinutesRunning).toBe(10);
		expect(record?.reportedAt).toBeInstanceOf(Date);
	});
});
