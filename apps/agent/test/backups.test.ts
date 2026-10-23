import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BackupManager } from "../src/backups";
import type { GameManager } from "../src/game";
import { tempDir } from "./helpers";

let base = "";
let dataDir = "";
let cleanup: () => Promise<void> = async () => undefined;

const manager = () =>
	new BackupManager({
		backupDir: join(base, "backups"),
		dataDir,
		emit: () => undefined,
		game: {} as GameManager,
	});

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	dataDir = join(base, "data");
	await mkdir(dataDir);
});
afterEach(async () => {
	await cleanup();
});

describe("restore crash recovery", () => {
	test("rolls back a restore interrupted during extraction", async () => {
		const aside = join(base, ".alchemy-restore-abc123");
		await mkdir(join(aside, "world"), { recursive: true });
		await writeFile(join(aside, "world/level.dat"), "original");
		await writeFile(join(dataDir, "partial.txt"), "half extracted");
		await manager().init();
		expect(await readdir(dataDir)).toEqual(["world"]);
		expect(await readFile(join(dataDir, "world/level.dat"), "utf8")).toBe(
			"original"
		);
		expect((await readdir(base)).sort()).toEqual(["backups", "data"]);
	});

	test("moves entries back when interrupted while moving aside", async () => {
		const aside = join(base, ".alchemy-restore-move-abc123");
		await mkdir(aside);
		await writeFile(join(aside, "a.txt"), "a");
		await writeFile(join(dataDir, "b.txt"), "b");
		await manager().init();
		expect((await readdir(dataDir)).sort()).toEqual(["a.txt", "b.txt"]);
	});

	test("keeps restored data when only the cleanup was interrupted", async () => {
		const done = join(base, ".alchemy-restored-abc123");
		await mkdir(done);
		await writeFile(join(done, "old.txt"), "old");
		await writeFile(join(dataDir, "new.txt"), "new");
		await manager().init();
		expect(await readdir(dataDir)).toEqual(["new.txt"]);
		expect((await readdir(base)).sort()).toEqual(["backups", "data"]);
	});
});
