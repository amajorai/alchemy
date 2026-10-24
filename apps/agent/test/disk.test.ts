import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DiskEvent } from "@alchemy/shared/protocol";
import { DISK_FULL_PERCENT, DiskEventSchema } from "@alchemy/shared/protocol";
import {
	DiskMonitor,
	type DiskUsage,
	diskUsageFrom,
	nextDiskLevel,
} from "../src/disk";
import { FileManager } from "../src/fs";
import { UploadManager } from "../src/uploads";
import { tempDir } from "./helpers";

const usageAt = (usedPct: number): DiskUsage => ({
	freeBytes: (100 - usedPct) * 1000,
	totalBytes: 100_000,
	usedBytes: usedPct * 1000,
	usedPct,
});

/** A monitor fed a scripted sequence of usage percentages. */
function scripted(percents: number[]): {
	events: DiskEvent[];
	monitor: DiskMonitor;
} {
	const events: DiskEvent[] = [];
	let index = 0;
	const monitor = new DiskMonitor({
		dir: "/unused",
		emit: (event) => events.push(event),
		sample: () => {
			const pct = percents[Math.min(index, percents.length - 1)] ?? 0;
			index += 1;
			return Promise.resolve(usageAt(pct));
		},
	});
	return { events, monitor };
}

describe("disk usage (v3 H9)", () => {
	test("statfs numbers: used is blocks minus bfree, free is bavail", () => {
		// 75 used / (75 used + 10 available): reserved blocks are excluded.
		expect(
			diskUsageFrom({ bavail: 10, bfree: 25, blocks: 100, bsize: 4096 })
		).toEqual({
			freeBytes: 10 * 4096,
			totalBytes: 100 * 4096,
			usedBytes: 75 * 4096,
			usedPct: 88.2,
		});
		expect(
			diskUsageFrom({ bavail: 0n, bfree: 0n, blocks: 3n, bsize: 1024n }).usedPct
		).toBe(100);
		expect(
			diskUsageFrom({ bavail: 0, bfree: 0, blocks: 0, bsize: 4096 }).usedPct
		).toBe(0);
		expect(
			diskUsageFrom({ bavail: 1, bfree: 1, blocks: 3, bsize: 1 }).usedPct
		).toBe(66.7);
	});

	test("ext4 reserved blocks: full for unprivileged writers reads as 100%", () => {
		// 5% reserved for root, everything else used: bavail is 0.
		const usage = diskUsageFrom({
			bavail: 0,
			bfree: 50,
			blocks: 1000,
			bsize: 4096,
		});
		expect(usage.usedPct).toBe(100);
		expect(usage.usedPct).toBeGreaterThanOrEqual(DISK_FULL_PERCENT);
		expect(usage.freeBytes).toBe(0);
		// Without a reserve the formula matches blocks - bfree.
		expect(
			diskUsageFrom({ bavail: 25, bfree: 25, blocks: 100, bsize: 1 }).usedPct
		).toBe(75);
	});

	test("levels rise immediately and clear only below level minus hysteresis", () => {
		expect(nextDiskLevel(null, 50)).toBeUndefined();
		expect(nextDiskLevel(null, 85)).toBe(85);
		expect(nextDiskLevel(null, 99)).toBe(98);
		expect(nextDiskLevel(85, 90)).toBeUndefined();
		expect(nextDiskLevel(85, 95.5)).toBe(95);
		// 83.5 >= 85 - 2: still held.
		expect(nextDiskLevel(85, 83.5)).toBeUndefined();
		expect(nextDiskLevel(85, 82.9)).toBeNull();
		// Falling from 98 to 94: 98 and 95 cleared? 94 >= 93 keeps 95.
		expect(nextDiskLevel(98, 94)).toBe(95);
		expect(nextDiskLevel(98, 92)).toBe(85);
		expect(nextDiskLevel(98, 10)).toBeNull();
	});

	test("emits disk events on transitions only", async () => {
		const { events, monitor } = scripted([50, 86, 87, 96, 94, 92, 84, 82, 82]);
		for (let i = 0; i < 9; i += 1) {
			await monitor.sample();
		}
		expect(events).toEqual([
			{ event: "disk", level: 85, usedPct: 86 },
			{ event: "disk", level: 95, usedPct: 96 },
			{ event: "disk", level: 85, usedPct: 92 },
			{ event: "disk", level: null, usedPct: 82 },
		]);
		for (const event of events) {
			expect(DiskEventSchema.parse(event)).toEqual(event);
		}
		expect(monitor.currentLevel).toBeNull();
	});

	test("announce re-emits a raised level only", async () => {
		const { events, monitor } = scripted([60, 98.4, 90]);
		expect(monitor.announce()).toBe(false);
		await monitor.sample();
		expect(monitor.announce()).toBe(false);
		expect(events).toEqual([]);
		await monitor.sample();
		expect(monitor.announce()).toBe(true);
		expect(events).toEqual([
			{ event: "disk", level: 98, usedPct: 98.4 },
			{ event: "disk", level: 98, usedPct: 98.4 },
		]);
		await monitor.sample();
		expect(monitor.announce()).toBe(true);
		expect(events.at(-1)).toEqual({ event: "disk", level: 85, usedPct: 90 });
	});

	test("refuses work with disk_full at 98%", async () => {
		const { monitor } = scripted([97.9, 98]);
		await monitor.assertNotFull("upload files");
		const error = await monitor
			.assertNotFull("upload files")
			.catch((e: unknown) => e);
		expect((error as { code?: string }).code).toBe("disk_full");
		expect((error as Error).message).toContain("upload files");
	});

	test("a failing statfs never throws or refuses", async () => {
		const monitor = new DiskMonitor({
			dir: "/unused",
			emit: () => undefined,
			sample: () => Promise.reject(new Error("EIO")),
		});
		expect(await monitor.sample()).toBeNull();
		await monitor.assertNotFull("anything");
	});

	test("samples the real filesystem by default", async () => {
		const monitor = new DiskMonitor({ dir: "/", emit: () => undefined });
		const usage = await monitor.sample();
		expect(usage?.totalBytes).toBeGreaterThan(0);
		expect(monitor.latest).toEqual(usage);
	});
});

describe("disk_full refusals", () => {
	let root = "";
	let cleanup: () => Promise<void> = async () => undefined;

	beforeEach(async () => {
		const t = await tempDir();
		({ cleanup } = t);
		root = join(t.dir, "data");
		await mkdir(root);
	});
	afterEach(async () => {
		await cleanup();
	});

	test("uploads, extracts, archives and downloads are refused on a full disk", async () => {
		const { monitor } = scripted([99]);
		const files = new FileManager(root, () => null, { disk: monitor });
		const uploads = new UploadManager(files);
		const code = (promise: Promise<unknown>) =>
			promise.then(
				() => "ok",
				(error: { code?: string }) => error.code
			);
		expect(await code(uploads.begin("a.jar", 10))).toBe("disk_full");
		expect(await code(files.extract("a.zip", ""))).toBe("disk_full");
		expect(await code(files.compress(["a"], "a.zip"))).toBe("disk_full");
		expect(await code(files.pull("a", "https://example.com/a"))).toBe(
			"disk_full"
		);
		// Freeing space stays possible.
		await files.writeText("notes.txt", "x");
		expect(await code(files.delete(["notes.txt"]))).toBe("ok");
		await uploads.close();
	});
});
