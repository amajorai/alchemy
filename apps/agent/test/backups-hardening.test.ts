import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	readdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { AgentEvent, Backup } from "@alchemy/shared/protocol";
import {
	BackupManager,
	type BackupManagerOptions,
	backupSpaceNeeded,
	MAX_BACKUPS,
	MAX_FAILED_BACKUPS,
	restoreTarSucceeded,
} from "../src/backups";
import type { DiskUsage } from "../src/disk";
import { AgentError } from "../src/errors";
import type { GameManager } from "../src/game";
import { rootTestMode, tempDir, waitFor } from "./helpers";

const isRoot = rootTestMode();
const OWNER = { gid: 1000, uid: 1000 };
const GIB = 1024 ** 3;
const SETUID_BITS = 0o6000;

let base = "";
let dataDir = "";
let backupDir = "";
let cleanup: () => Promise<void> = async () => undefined;
let events: AgentEvent[] = [];

/** The parts of the GameManager backups use, with the game stopped. */
const stoppedGame = {
	config: null,
	exclusive: async <T>(
		fn: (ops: {
			start: () => Promise<void>;
			stop: () => Promise<void>;
		}) => Promise<T>
	) => await fn({ start: async () => undefined, stop: async () => undefined }),
	isRunning: false,
	systemLine: () => undefined,
} as unknown as GameManager;

const plentyOfSpace = async (): Promise<DiskUsage> => ({
	freeBytes: 100 * GIB,
	totalBytes: 200 * GIB,
	usedBytes: 100 * GIB,
	usedPct: 50,
});

function manager(options: Partial<BackupManagerOptions> = {}): BackupManager {
	return new BackupManager({
		backupDir,
		dataDir,
		diskUsage: plentyOfSpace,
		emit: (event) => events.push(event),
		game: stoppedGame,
		...options,
	});
}

async function waitForReady(id: string): Promise<Backup> {
	const finished = () =>
		events.find(
			(e): e is Extract<AgentEvent, { event: "backup" }> =>
				e.event === "backup" &&
				e.backup.id === id &&
				(e.backup.status === "ready" || e.backup.status === "failed")
		);
	await waitFor(() => finished() !== undefined, {
		message: "backup did not finish",
		timeoutMs: 20_000,
	});
	return (finished() as Extract<AgentEvent, { event: "backup" }>).backup;
}

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	await chmod(base, 0o755);
	dataDir = join(base, "data");
	backupDir = join(base, "backups");
	await mkdir(dataDir);
	await mkdir(backupDir);
	events = [];
});
afterEach(async () => {
	await cleanup();
});

describe("backup metadata and space checks (v3 H9)", () => {
	test("scheduleId is stored in the metadata and listed", async () => {
		await writeFile(join(dataDir, "a.txt"), "a");
		const backups = manager();
		await backups.init();
		const created = await backups.create("nightly", "sch_123");
		expect(created.scheduleId).toBe("sch_123");
		expect((await waitForReady(created.id)).status).toBe("ready");
		const { backups: listed } = await backups.list();
		expect(listed[0]).toMatchObject({ scheduleId: "sch_123", status: "ready" });
		const manual = await backups.create("manual");
		expect(manual.scheduleId).toBeUndefined();
		await waitForReady(manual.id);
	});

	test("failed entries do not count toward the limit and are pruned", async () => {
		await writeFile(join(dataDir, "a.txt"), "a");
		const failedCount = MAX_BACKUPS + 5;
		for (let i = 0; i < failedCount; i += 1) {
			const failed: Backup = {
				createdAt: 1000 + i,
				error: "Interrupted",
				id: `bk_failed_${i}`,
				name: "nightly",
				scheduleId: "sch_1",
				sizeBytes: 0,
				status: "failed",
			};
			await writeFile(
				join(backupDir, `${failed.id}.json`),
				JSON.stringify(failed)
			);
		}
		const backups = manager();
		await backups.init();
		const created = await backups.create("nightly", "sch_1");
		expect((await waitForReady(created.id)).status).toBe("ready");
		const { backups: listed } = await backups.list();
		const failed = listed.filter((b) => b.status === "failed");
		expect(failed).toHaveLength(MAX_FAILED_BACKUPS);
		// The newest failures are kept.
		expect(failed[0]?.id).toBe(`bk_failed_${failedCount - 1}`);
		expect(failed.some((b) => b.id === "bk_failed_0")).toBe(false);
	});

	test("needs 1.2x the last backup and at least 10% of the Volume", () => {
		expect(backupSpaceNeeded(0, 100 * GIB)).toBe(10 * GIB);
		expect(backupSpaceNeeded(20 * GIB, 100 * GIB)).toBe(24 * GIB);
		expect(backupSpaceNeeded(1000, 0)).toBe(1200);
	});

	test("refuses to start tar without enough free space", async () => {
		const backups = manager({
			diskUsage: async () => ({
				freeBytes: 5 * GIB,
				totalBytes: 100 * GIB,
				usedBytes: 95 * GIB,
				usedPct: 95,
			}),
		});
		const error = await backups.create("x").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(AgentError);
		expect((error as AgentError).code).toBe("too_large");
		expect(await readdir(backupDir)).toEqual([]);
	});

	test("without the Volume reserve only the last backup size counts", async () => {
		const backups = manager({
			diskUsage: async () => ({
				freeBytes: GIB,
				totalBytes: 100 * GIB,
				usedBytes: 99 * GIB,
				usedPct: 50,
			}),
			reserveVolumeShare: false,
		});
		const created = await backups.create("x");
		expect((await waitForReady(created.id)).status).toBe("ready");
	});

	test("refuses with disk_full when the disk guard does", async () => {
		const backups = manager({
			disk: {
				assertNotFull: () =>
					Promise.reject(new AgentError("disk_full", "The disk is 99% full")),
			},
		});
		const error = await backups.create("x").catch((e: unknown) => e);
		expect((error as AgentError).code).toBe("disk_full");
	});
});

describe("hardened backup and restore (v3 H2)", () => {
	test("restore tar exit codes: only refused device nodes are tolerated", () => {
		expect(restoreTarSucceeded(0, "")).toBe(true);
		expect(
			restoreTarSucceeded(
				2,
				"tar: ./dev: Cannot mknod: Operation not permitted\ntar: Exiting with failure status due to previous errors\n"
			)
		).toBe(true);
		expect(
			restoreTarSucceeded(
				2,
				"tar: ./a: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n"
			)
		).toBe(false);
		expect(restoreTarSucceeded(2, "")).toBe(false);
		expect(restoreTarSucceeded(1, "")).toBe(false);
	});

	test("backups skip FIFOs and agent temp files but keep files, dirs and symlinks", async () => {
		await mkdir(join(dataDir, "world"));
		await writeFile(join(dataDir, "world/level.dat"), "level");
		await symlink("world/level.dat", join(dataDir, "latest"));
		await writeFile(join(dataDir, "x.alchemy-tmp-abc"), "temp");
		Bun.spawnSync(["mkfifo", join(dataDir, "pipe")]);
		const backups = manager();
		const created = await backups.create("b");
		expect((await waitForReady(created.id)).status).toBe("ready");
		const listing = Bun.spawnSync([
			"tar",
			"-tzf",
			join(backupDir, `${created.id}.tar.gz`),
		]);
		const names = listing.stdout.toString().trim().split("\n").sort();
		expect(names).toEqual(["./latest", "./world/", "./world/level.dat"]);
	});

	test.skipIf(!isRoot)(
		"restoring a setuid file and a char device produces neither",
		async () => {
			// A hostile archive planted in the backups dir.
			const evil = join(base, "evil");
			await mkdir(evil);
			await writeFile(join(evil, "suid"), "#!/bin/sh\n");
			await chmod(join(evil, "suid"), 0o4755);
			Bun.spawnSync(["mknod", join(evil, "mem"), "c", "1", "1"]);
			await symlink("/etc", join(evil, "escape"));
			await writeFile(join(evil, "world.txt"), "kept");
			const id = "bk_evil";
			const packed = Bun.spawnSync([
				"tar",
				"-czf",
				join(backupDir, `${id}.tar.gz`),
				"-C",
				evil,
				".",
			]);
			expect(packed.exitCode).toBe(0);
			await writeFile(
				join(backupDir, `${id}.json`),
				JSON.stringify({
					createdAt: Date.now(),
					id,
					name: "evil",
					sizeBytes: 1,
					status: "ready",
				})
			);
			await writeFile(join(dataDir, "before.txt"), "old");
			const backups = manager({ owner: () => OWNER });
			await backups.init();
			await backups.restore(id);
			const names = (await readdir(dataDir)).sort();
			expect(names).toEqual(["suid", "world.txt"]);
			const suid = await stat(join(dataDir, "suid"));
			// biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
			expect(suid.mode & SETUID_BITS).toBe(0);
			expect(suid.uid).toBe(OWNER.uid);
			expect((await lstat(dataDir)).uid).toBe(OWNER.uid);
			expect(await readFile(join(dataDir, "world.txt"), "utf8")).toBe("kept");
		}
	);

	test.skipIf(!isRoot)(
		"as root, backups read the data dir as the owner",
		async () => {
			await writeFile(join(dataDir, "public.txt"), "ok");
			// A root-only file the game uid cannot read is not archived.
			await writeFile(join(dataDir, "root-only.txt"), "secret", {
				mode: 0o600,
			});
			const backups = manager({ owner: () => OWNER });
			const created = await backups.create("b");
			expect((await waitForReady(created.id)).status).toBe("ready");
			const listing = Bun.spawnSync([
				"tar",
				"-tzf",
				join(backupDir, `${created.id}.tar.gz`),
			]);
			expect(listing.stdout.toString().trim().split("\n")).toEqual([
				"./public.txt",
			]);
			// The archive itself is written by the agent, private to root.
			const archive = await stat(join(backupDir, `${created.id}.tar.gz`));
			expect(archive.uid).toBe(0);
		}
	);
});
