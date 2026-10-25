import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import type { PolarClient } from "@alchemy/auth/lib/payments";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { toObjectId } from "@alchemy/db/ids";
import { UsageMinimum } from "@alchemy/db/models/usage-minimum.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";
import {
	USAGE_MINIMUM_EVENT_NAME,
	USAGE_MINIMUM_MONTHLY_CENTS,
} from "@alchemy/shared/plans";

import {
	BACKOFF_BASE_MS,
	BACKOFF_MAX_MS,
	minimumShortfallCents,
	monthRange,
	recordCents,
	reportUsageMinimums,
	SETTLE_AFTER_MONTH_END_MS,
	settleAndReportMinimums,
	settleUsageMinimums,
} from "../src/billing/usage-minimum";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";

/**
 * v7 M12: the usage-mode monthly minimum (money code), with a fake
 * `polar.events.ingest` and fixed clocks only.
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
			UsageMinimum.deleteMany({}),
			UsageRecord.deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

interface IngestCall {
	events: {
		externalCustomerId: string;
		externalId: string;
		metadata: Record<string, unknown>;
		name: string;
		timestamp: Date;
	}[];
}

function fakePolar(fail: Error | null = null) {
	const calls: IngestCall[] = [];
	const polar = {
		events: {
			ingest: (input: IngestCall) => {
				calls.push(input);
				return fail ? Promise.reject(fail) : Promise.resolve({});
			},
		},
	} as unknown as PolarClient;
	return { calls, polar };
}

const AUGUST_SETTLED = new Date("2026-09-02T00:00:00Z");

function pendingRow(
	userId: string,
	fields: Partial<{
		attempts: number;
		month: string;
		nextAttemptAt: Date | null;
		shortfallCents: number;
	}> = {}
) {
	return UsageMinimum.create({
		meteredCents: 120,
		month: "2026-08",
		shortfallCents: 180,
		userId,
		...fields,
	});
}

describe("v7 M12: usage minimum (pure)", () => {
	itMongo("shortfall and record cents", () => {
		expect(minimumShortfallCents(0)).toBe(USAGE_MINIMUM_MONTHLY_CENTS);
		expect(minimumShortfallCents(USAGE_MINIMUM_MONTHLY_CENTS + 1)).toBe(0);
		expect(minimumShortfallCents(299.2)).toBe(1);
		// Unknown plan: only the static IP minutes count.
		expect(
			recordCents({
				minutesHibernated: 0,
				minutesRunning: 60,
				minutesStaticIp: 0,
				planId: "no-such-plan" as never,
				userId: "u",
			})
		).toBe(0);
		expect(monthRange("2026-12").end.toISOString()).toBe(
			"2027-01-01T00:00:00.000Z"
		);
		return Promise.resolve();
	});
});

describe("v7 M12: reportUsageMinimums", () => {
	itMongo("ingests pending rows once and marks them sent", async () => {
		await pendingRow("user-a");
		await pendingRow("user-b", { month: "2026-07", shortfallCents: 50 });
		const { calls, polar } = fakePolar();
		expect(await reportUsageMinimums(polar, AUGUST_SETTLED)).toBe(2);
		expect(calls).toHaveLength(1);
		const events = calls[0]?.events ?? [];
		expect(events.map((event) => event.externalId).sort()).toEqual([
			"minimum:user-a:2026-08",
			"minimum:user-b:2026-07",
		]);
		const a = events.find((event) => event.externalCustomerId === "user-a");
		expect(a?.name).toBe(USAGE_MINIMUM_EVENT_NAME);
		expect(a?.metadata).toEqual({
			cents: 180,
			meteredCents: 120,
			month: "2026-08",
		});
		expect(a?.timestamp).toEqual(AUGUST_SETTLED);
		const rows = await UsageMinimum.find({}).lean();
		for (const row of rows) {
			expect(row.status).toBe("sent");
			expect(row.lastError).toBeNull();
			expect(row.nextAttemptAt).toBeNull();
			expect(row.reportedAt).toEqual(AUGUST_SETTLED);
		}
		// Nothing pending: no second ingest.
		expect(await reportUsageMinimums(polar, AUGUST_SETTLED)).toBe(0);
		expect(calls).toHaveLength(1);
	});

	itMongo("a failed ingest backs off per row", async () => {
		await pendingRow("fresh");
		await pendingRow("retried", { attempts: 3, month: "2026-07" });
		await pendingRow("capped", { attempts: 10, month: "2026-06" });
		const { polar } = fakePolar(new Error(`polar down ${"x".repeat(900)}`));
		expect(await reportUsageMinimums(polar, AUGUST_SETTLED)).toBe(0);
		const byUser = new Map(
			(await UsageMinimum.find({}).lean()).map((row) => [row.userId, row])
		);
		const at = (userId: string) =>
			byUser.get(userId)?.nextAttemptAt?.getTime() ?? 0;
		const now = AUGUST_SETTLED.getTime();
		expect(at("fresh")).toBe(now + BACKOFF_BASE_MS);
		expect(at("retried")).toBe(now + BACKOFF_BASE_MS * 2 ** 3);
		expect(at("capped")).toBe(now + BACKOFF_MAX_MS);
		for (const row of byUser.values()) {
			expect(row.status).toBe("pending");
			expect(row.lastError?.length).toBe(500);
			expect(row.lastError?.startsWith("polar down")).toBe(true);
		}
		expect(byUser.get("fresh")?.attempts).toBe(1);
		expect(byUser.get("retried")?.attempts).toBe(4);
	});

	itMongo("rows waiting for their retry are not picked up", async () => {
		await pendingRow("later", {
			nextAttemptAt: new Date(AUGUST_SETTLED.getTime() + 60_000),
		});
		await pendingRow("due", {
			month: "2026-07",
			nextAttemptAt: new Date(AUGUST_SETTLED.getTime() - 1),
		});
		const { calls, polar } = fakePolar();
		expect(await reportUsageMinimums(polar, AUGUST_SETTLED)).toBe(1);
		expect(calls[0]?.events.map((event) => event.externalCustomerId)).toEqual([
			"due",
		]);
		const later = await UsageMinimum.findOne({ userId: "later" }).lean();
		expect(later?.status).toBe("pending");
	});
});

describe("v7 M12: settleAndReportMinimums", () => {
	const usage = (userId: string, minutesRunning: number) =>
		UsageRecord.create({
			minutesHibernated: 0,
			minutesRunning,
			periodStart: new Date("2026-08-10T10:00:00Z"),
			planId: "spark",
			serverId: toObjectId("64b000000000000000000001"),
			status: "sent",
			userId,
		});

	itMongo("is a no-op before SETTLE_AFTER_MONTH_END_MS", async () => {
		await usage("early", 60);
		const { calls, polar } = fakePolar();
		const tooEarly = new Date(
			Date.UTC(2026, 8, 1) + SETTLE_AFTER_MONTH_END_MS - 1
		);
		expect(await settleUsageMinimums(tooEarly, "2026-08")).toBe(0);
		expect(await settleAndReportMinimums(polar, tooEarly)).toBe(0);
		expect(await UsageMinimum.countDocuments()).toBe(0);
		expect(calls).toHaveLength(0);
	});

	itMongo("settles the previous month, then reports it", async () => {
		await usage("small", 60);
		// A month's worth of running: above the minimum, no row.
		await usage("big", 31 * 24 * 60);
		const { calls, polar } = fakePolar();
		const settled = new Date(
			Date.UTC(2026, 8, 1) + SETTLE_AFTER_MONTH_END_MS + 1
		);
		expect(await settleAndReportMinimums(polar, settled)).toBe(1);
		expect(calls[0]?.events[0]?.externalId).toBe("minimum:small:2026-08");
		const row = await UsageMinimum.findOne({ userId: "small" }).lean();
		expect(row?.status).toBe("sent");
		expect(await UsageMinimum.countDocuments({ userId: "big" })).toBe(0);
		// Once per process and month: the second call only reports (nothing).
		expect(await settleAndReportMinimums(polar, settled)).toBe(0);
	});
});
