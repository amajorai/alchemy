import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";
import { FileManager } from "../src/fs";
import { levelDatSeed, parseNbt } from "../src/nbt";
import { parseOwner } from "../src/owner";
import {
	getProperty,
	pickImportRoot,
	setProperties,
	WorldManager,
} from "../src/worlds";
import { rootTestMode, tempDir } from "./helpers";

const IS_ROOT = rootTestMode();
const MORE_THAN_ONE = /more than one/;
const NO_LEVEL_DAT = /level\.dat/;
const OWNER = IS_ROOT ? "1000:1000" : "";

// ---------------------------------------------------------------------------
// NBT fixtures
// ---------------------------------------------------------------------------

function nbtName(name: string, little: boolean): Buffer {
	const bytes = Buffer.from(name, "utf8");
	const length = Buffer.alloc(2);
	if (little) {
		length.writeUInt16LE(bytes.length);
	} else {
		length.writeUInt16BE(bytes.length);
	}
	return Buffer.concat([length, bytes]);
}

function longTag(name: string, value: bigint, little: boolean): Buffer {
	const payload = Buffer.alloc(8);
	if (little) {
		payload.writeBigInt64LE(value);
	} else {
		payload.writeBigInt64BE(value);
	}
	return Buffer.concat([Buffer.from([4]), nbtName(name, little), payload]);
}

function compound(name: string, body: Buffer[], little: boolean): Buffer {
	return Buffer.concat([
		Buffer.from([10]),
		nbtName(name, little),
		...body,
		Buffer.from([0]),
	]);
}

/** Java level.dat (gzip, big endian) with `Data.WorldGenSettings.seed`. */
function javaLevelDat(seed: bigint): Buffer {
	const settings = compound(
		"WorldGenSettings",
		[longTag("seed", seed, false)],
		false
	);
	const data = compound("Data", [settings], false);
	return gzipSync(compound("", [data], false));
}

/** Bedrock level.dat: 8-byte header + little-endian NBT with `RandomSeed`. */
function bedrockLevelDat(seed: bigint): Buffer {
	const body = compound("", [longTag("RandomSeed", seed, true)], true);
	const header = Buffer.alloc(8);
	header.writeInt32LE(10, 0);
	header.writeInt32LE(body.length, 4);
	return Buffer.concat([header, body]);
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let base = "";
let root = "";
let cleanup: () => Promise<void> = async () => undefined;
let running = false;

function config(
	gameId: string,
	env: Record<string, string> = {}
): GameRuntimeConfig {
	return {
		autoStart: false,
		container: { capAdd: [], pidsLimit: 2048 },
		cpuLimit: 1,
		dataMountPath: "/data",
		env,
		fileOwner: OWNER,
		gameId,
		image: "x",
		memoryLimitMb: 1024,
		ports: [],
		query: "none",
		startedPattern: "",
		stopCommand: "stop",
	};
}

function worlds(runtime: GameRuntimeConfig): WorldManager {
	const files = new FileManager(root, () => parseOwner(runtime.fileOwner));
	return new WorldManager({
		files,
		game: {
			config: runtime,
			exclusive: (fn) => fn(),
			get isRunning() {
				return running;
			},
		},
	});
}

/** Hand fixtures to the game uid (the helper drops to it when we are root). */
function chownTree(path: string): void {
	if (IS_ROOT) {
		Bun.spawnSync(["chown", "-R", OWNER, path]);
	}
}

async function put(rel: string, content: string | Buffer): Promise<void> {
	const abs = join(root, rel);
	await mkdir(join(abs, ".."), { recursive: true });
	await writeFile(abs, content);
}

function zip(cwd: string, archive: string, ...paths: string[]): void {
	const result = Bun.spawnSync(["zip", "-r", "-q", archive, ...paths], { cwd });
	expect(result.exitCode).toBe(0);
}

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	await chmod(base, 0o755);
	root = join(base, "data");
	await mkdir(root);
	running = false;
});
afterEach(async () => {
	await cleanup();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("nbt", () => {
	test("reads Java and Bedrock seeds and rejects garbage", () => {
		expect(levelDatSeed(javaLevelDat(-1234567890123n))).toBe("-1234567890123");
		expect(levelDatSeed(bedrockLevelDat(42n))).toBe("42");
		expect(levelDatSeed(Buffer.from("not nbt at all"))).toBeNull();
		expect(levelDatSeed(gzipSync(Buffer.from([10, 0, 0, 3])))).toBeNull();
		expect(() => parseNbt(Buffer.from([10, 0, 0, 9, 0, 1, 0x7f]))).toThrow();
	});
});

describe("server.properties", () => {
	test("updates keys in place and appends missing ones", () => {
		const text = "#comment\nlevel-name=world\nmotd=Hi there\n";
		const next = setProperties(text, {
			"level-name": "other",
			"level-seed": "a\\b",
		});
		expect(next).toBe(
			"#comment\nlevel-name=other\nmotd=Hi there\nlevel-seed=a\\\\b\n"
		);
		expect(getProperty(next, "level-seed")).toBe("a\\b");
		expect(getProperty(next, "level-name")).toBe("other");
		expect(getProperty(null, "level-name")).toBeNull();
	});
});

describe("import root detection", () => {
	test("picks a single root or a Bukkit-style export, refuses ambiguity", () => {
		expect(pickImportRoot("java", ["MyWorld/MyWorld"])).toEqual({
			root: "MyWorld/MyWorld",
			split: false,
		});
		expect(
			pickImportRoot("java", ["world", "world_nether", "world_the_end"])
		).toEqual({ root: "world", split: true });
		expect(() => pickImportRoot("java", ["a", "b"])).toThrow(MORE_THAN_ONE);
		expect(() => pickImportRoot("java", [])).toThrow(NO_LEVEL_DAT);
		expect(() => pickImportRoot("bedrock", ["a", "b"])).toThrow();
	});
});

describe("java worlds", () => {
	test("lists split worlds with seeds, the active one first", async () => {
		await put("server.properties", "level-name=survival\n");
		await put("survival/level.dat", javaLevelDat(99n));
		await put("survival_nether/level.dat", javaLevelDat(99n));
		await put("survival_nether/DIM-1/region/r.0.0.mca", "n");
		await put("survival_the_end/DIM1/region/r.0.0.mca", "e");
		await put("creative/level.dat", javaLevelDat(7n));
		await put("plugins/Foo/config.yml", "x: 1");
		chownTree(root);
		const result = await worlds(
			config("minecraft-java", { TYPE: "PAPER" })
		).list(true);
		expect(result.active).toBe("survival");
		expect(result.layout).toBe("java-split");
		expect(result.worlds.map((world) => world.name)).toEqual([
			"survival",
			"creative",
		]);
		const [survival, creative] = result.worlds;
		expect(survival).toMatchObject({
			active: true,
			dimensionPaths: ["survival_nether", "survival_the_end"],
			layout: "java-split",
			path: "survival",
			seed: "99",
		});
		expect(survival?.sizeBytes).toBeGreaterThan(0);
		expect(creative).toMatchObject({
			active: false,
			layout: "java-vanilla",
			seed: "7",
		});
	});

	test("active is null when level-name points at a missing world", async () => {
		await put("server.properties", "level-name=fresh\n");
		chownTree(root);
		const result = await worlds(
			config("minecraft-java", { TYPE: "FABRIC" })
		).list();
		expect(result).toEqual({
			active: null,
			layout: "java-vanilla",
			worlds: [],
		});
	});

	test("activate, reset and delete", async () => {
		await put("server.properties", "level-name=world\nlevel-seed=1\n");
		await put("world/level.dat", javaLevelDat(1n));
		await put("other/level.dat", javaLevelDat(2n));
		chownTree(root);
		const manager = worlds(config("minecraft-java", { TYPE: "VANILLA" }));

		running = true;
		await expect(manager.activate("other")).rejects.toMatchObject({
			code: "busy",
		});
		running = false;
		await expect(manager.activate("missing")).rejects.toMatchObject({
			code: "not_found",
		});
		const activated = await manager.activate("other");
		expect(activated.active).toBe("other");
		expect(await readFile(join(root, "server.properties"), "utf8")).toContain(
			"level-name=other"
		);

		await expect(manager.delete("other")).rejects.toMatchObject({
			code: "invalid_params",
		});
		running = true;
		const afterDelete = await manager.delete("world");
		running = false;
		expect(afterDelete.worlds.map((world) => world.name)).toEqual(["other"]);

		const reset = await manager.reset(undefined, "12345");
		expect(reset.active).toBeNull();
		const properties = await readFile(join(root, "server.properties"), "utf8");
		expect(getProperty(properties, "level-name")).toBe("other");
		expect(getProperty(properties, "level-seed")).toBe("12345");
		expect(await readdir(root)).not.toContain("other");
		await expect(manager.reset(undefined, "bad\nseed")).rejects.toMatchObject({
			code: "invalid_params",
		});
	});

	test("imports a nested vanilla zip into the split layout", async () => {
		const upload = join(base, "upload");
		await mkdir(join(upload, "MyWorld/MyWorld/DIM-1/region"), {
			recursive: true,
		});
		await mkdir(join(upload, "MyWorld/MyWorld/DIM1/region"), {
			recursive: true,
		});
		await mkdir(join(upload, "MyWorld/MyWorld/region"), { recursive: true });
		await writeFile(
			join(upload, "MyWorld/MyWorld/level.dat"),
			javaLevelDat(5n)
		);
		await writeFile(join(upload, "MyWorld/MyWorld/region/r.0.0.mca"), "o");
		await writeFile(
			join(upload, "MyWorld/MyWorld/DIM-1/region/r.0.0.mca"),
			"n"
		);
		await writeFile(join(upload, "MyWorld/MyWorld/DIM1/region/r.0.0.mca"), "e");
		await mkdir(join(root, "uploads"));
		zip(upload, join(root, "uploads/world.zip"), "MyWorld");
		chownTree(root);
		const manager = worlds(config("minecraft-java", { TYPE: "PAPER" }));
		const result = await manager.import("uploads/world.zip", "imported", true);
		expect(result.active).toBe("imported");
		const world = result.worlds.find((entry) => entry.name === "imported");
		expect(world).toMatchObject({
			dimensionPaths: ["imported_nether", "imported_the_end"],
			layout: "java-split",
			seed: "5",
		});
		expect(
			await readFile(
				join(root, "imported_nether/DIM-1/region/r.0.0.mca"),
				"utf8"
			)
		).toBe("n");
		expect(
			await readFile(
				join(root, "imported_the_end/DIM1/region/r.0.0.mca"),
				"utf8"
			)
		).toBe("e");
		expect(await readdir(join(root, "imported"))).toEqual([
			"level.dat",
			"region",
		]);
		// The archive and the staging dir are gone.
		expect(await readdir(join(root, "uploads"))).toEqual([]);
		expect(
			(await readdir(root)).some((name) => name.startsWith(".alchemy-"))
		).toBe(false);
		await expect(
			manager.import("uploads/world.zip", "imported", false)
		).rejects.toMatchObject({ code: "already_exists" });
	});

	test("imports a Paper export into a vanilla server", async () => {
		const upload = join(base, "upload");
		for (const [dir, dim] of [
			["world_nether", "DIM-1"],
			["world_the_end", "DIM1"],
		] as const) {
			await mkdir(join(upload, dir, dim), { recursive: true });
			await writeFile(join(upload, dir, "level.dat"), javaLevelDat(3n));
			await writeFile(join(upload, dir, dim, "data.mca"), dim);
		}
		await mkdir(join(upload, "world"), { recursive: true });
		await writeFile(join(upload, "world/level.dat"), javaLevelDat(3n));
		await mkdir(join(root, "uploads"));
		zip(
			upload,
			join(root, "uploads/paper.zip"),
			"world",
			"world_nether",
			"world_the_end"
		);
		chownTree(root);
		const manager = worlds(config("minecraft-java", { TYPE: "FABRIC" }));
		const result = await manager.import(
			"uploads/paper.zip",
			"converted",
			false
		);
		const world = result.worlds.find((entry) => entry.name === "converted");
		expect(world).toMatchObject({ dimensionPaths: [], layout: "java-vanilla" });
		expect(await readFile(join(root, "converted/DIM-1/data.mca"), "utf8")).toBe(
			"DIM-1"
		);
		expect(await readFile(join(root, "converted/DIM1/data.mca"), "utf8")).toBe(
			"DIM1"
		);
	});

	test("refuses archives with two worlds and uploads without level.dat", async () => {
		const upload = join(base, "upload");
		await mkdir(join(upload, "a"), { recursive: true });
		await mkdir(join(upload, "b"), { recursive: true });
		await writeFile(join(upload, "a/level.dat"), javaLevelDat(1n));
		await writeFile(join(upload, "b/level.dat"), javaLevelDat(2n));
		await mkdir(join(root, "uploads/empty"), { recursive: true });
		await writeFile(join(root, "uploads/empty/readme.txt"), "hi");
		zip(upload, join(root, "uploads/two.zip"), "a", "b");
		chownTree(root);
		const manager = worlds(config("minecraft-java", { TYPE: "PAPER" }));
		await expect(
			manager.import("uploads/two.zip", "x", false)
		).rejects.toMatchObject({ code: "invalid_params" });
		await expect(
			manager.import("uploads/empty", "x", false)
		).rejects.toMatchObject({ code: "invalid_params" });
		// Nothing was left behind; the uploads are untouched.
		expect((await readdir(root)).sort()).toEqual(["uploads"]);
		expect((await readdir(join(root, "uploads"))).sort()).toEqual([
			"empty",
			"two.zip",
		]);
	});

	test("imports an uploaded directory", async () => {
		await put("uploads/folder/inner/level.dat", javaLevelDat(8n));
		await put("uploads/folder/inner/region/r.mca", "r");
		chownTree(root);
		const manager = worlds(config("minecraft-java", { TYPE: "VANILLA" }));
		const result = await manager.import("uploads/folder", "fromdir", false);
		expect(result.worlds.map((world) => world.name)).toEqual(["fromdir"]);
		expect(await readdir(join(root, "uploads"))).toEqual([]);
	});

	test("refuses non-Minecraft games", async () => {
		await expect(worlds(config("cs2")).list()).rejects.toMatchObject({
			code: "unsupported",
		});
	});
});

describe("bedrock worlds", () => {
	test("lists worlds/ and imports .mcworld only", async () => {
		await put("server.properties", "level-name=Bedrock level\n");
		await put("worlds/Bedrock level/level.dat", bedrockLevelDat(11n));
		await put("worlds/Bedrock level/db/CURRENT", "x");
		const upload = join(base, "upload");
		await mkdir(join(upload, "db"), { recursive: true });
		await writeFile(join(upload, "level.dat"), bedrockLevelDat(12n));
		await writeFile(join(upload, "db/CURRENT"), "y");
		await writeFile(join(upload, "levelname.txt"), "Island");
		await mkdir(join(root, "uploads"));
		zip(upload, join(root, "uploads/island.mcworld"), ".");
		zip(upload, join(root, "uploads/island.zip"), ".");
		chownTree(root);
		const manager = worlds(config("minecraft-bedrock"));
		const listed = await manager.list();
		expect(listed).toMatchObject({
			active: "Bedrock level",
			layout: "bedrock",
			worlds: [
				{ name: "Bedrock level", path: "worlds/Bedrock level", seed: "11" },
			],
		});
		await expect(
			manager.import("uploads/island.zip", "Island", false)
		).rejects.toMatchObject({ code: "invalid_params" });
		const result = await manager.import(
			"uploads/island.mcworld",
			"Island",
			true
		);
		expect(result.active).toBe("Island");
		expect(
			result.worlds.find((world) => world.name === "Island")
		).toMatchObject({
			layout: "bedrock",
			path: "worlds/Island",
			seed: "12",
		});
		expect(await readFile(join(root, "worlds/Island/db/CURRENT"), "utf8")).toBe(
			"y"
		);
	});
});
