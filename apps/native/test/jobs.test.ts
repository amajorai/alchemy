/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
	isActiveJob,
	JobStatusTracker,
	jobDetail,
	jobTimestamp,
	parseJobRows,
} from "../lib/jobs";

const base = {
	action: "deploy",
	attempts: 1,
	createdAt: "2026-10-01T10:00:00.000Z",
	finishedAt: null,
	id: "job-1",
	serverId: "srv-1",
	startedAt: null,
	status: "queued",
} as const;

describe("parseJobRows", () => {
	test("parses v3 summaries newest first and drops logTail", () => {
		const rows = parseJobRows({
			jobs: [
				{ ...base, id: "old", logTail: "HCLOUD_TOKEN=[redacted]" },
				{ ...base, createdAt: "2026-10-02T10:00:00.000Z", id: "new" },
			],
		});
		expect(rows.map((row) => row.id)).toEqual(["new", "old"]);
		expect(rows[1]).not.toHaveProperty("logTail");
	});

	test("accepts pre-v3 ProvisionJobDto items but never keeps the raw log", () => {
		const [row] = parseJobRows({
			jobs: [
				{ ...base, error: "boom", log: "secret output", status: "failed" },
			],
		});
		expect(row?.status).toBe("failed");
		expect(row).not.toHaveProperty("log");
		expect(row).not.toHaveProperty("error");
	});

	test("skips malformed items and bodies", () => {
		expect(parseJobRows(null)).toEqual([]);
		expect(parseJobRows({ jobs: "nope" })).toEqual([]);
		expect(
			parseJobRows({
				jobs: [{ id: "x" }, { ...base, status: "exploded" }, base],
			})
		).toHaveLength(1);
	});

	test("limits the number of rows", () => {
		const jobs = Array.from({ length: 9 }, (_, index) => ({
			...base,
			id: `job-${index}`,
		}));
		expect(parseJobRows({ jobs })).toHaveLength(5);
		expect(parseJobRows({ jobs }, 2)).toHaveLength(2);
	});
});

describe("job copy", () => {
	test("failed jobs explain their error class", () => {
		expect(
			jobDetail({
				attempts: 1,
				errorClass: "provider_capacity",
				status: "failed",
			})
		).toContain("no capacity");
		expect(jobDetail({ attempts: 1, status: "failed" })).toContain(
			"full log in the web panel"
		);
	});

	test("retries show the attempt; finished jobs show nothing", () => {
		expect(jobDetail({ attempts: 2, status: "running" })).toBe("Attempt 2");
		expect(jobDetail({ attempts: 3, status: "succeeded" })).toBeNull();
		expect(isActiveJob({ status: "queued" })).toBe(true);
		expect(isActiveJob({ status: "canceled" })).toBe(false);
	});

	test("timestamp prefers finished, then started, then created", () => {
		expect(jobTimestamp(base)).toBe(base.createdAt);
		expect(jobTimestamp({ ...base, startedAt: "s" })).toBe("s");
		expect(jobTimestamp({ ...base, finishedAt: "f", startedAt: "s" })).toBe(
			"f"
		);
	});
});

test("JobStatusTracker only reports new jobs and status changes", () => {
	const tracker = new JobStatusTracker();
	expect(tracker.changed("a", "running")).toBe(true);
	expect(tracker.changed("a", "running")).toBe(false);
	expect(tracker.changed("a", "succeeded")).toBe(true);
	expect(tracker.changed("b", "queued")).toBe(true);
	tracker.reset();
	expect(tracker.changed("a", "succeeded")).toBe(true);
});
