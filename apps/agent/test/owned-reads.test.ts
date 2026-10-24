import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, chown, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FileManager } from "../src/fs";
import { rootTestMode, tempDir } from "./helpers";

const isRoot = rootTestMode();
const OWNER = { gid: 1000, uid: 1000 };
const HOST_SECRET = "AGENT_TOKEN=host-secret-value";
/** Reads in the race regression test (each read is one helper process). */
const RACE_READS = Number(process.env.AGENT_RACE_READS ?? 10_000);
const RACE_CONCURRENCY = 16;
const RACE_TIMEOUT_MS = 180_000;

let base = "";
let root = "";
let cleanup: () => Promise<void> = async () => undefined;

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	// The owner must be able to reach the data dir (as on the game VM).
	await chmod(base, 0o755);
	root = join(base, "data");
	await mkdir(root);
});
afterEach(async () => {
	await cleanup();
});

describe("owned reads (v3 H3)", () => {
	test("list, stat, readText and readChunk run through the helper", async () => {
		const files = new FileManager(root, () => null);
		await mkdir(join(root, "world"));
		await writeFile(join(root, "server.properties"), "motd=hi\n");
		await writeFile(join(root, "world/level.dat"), Buffer.from([1, 0, 2, 3]));
		await writeFile(join(root, "x.alchemy-tmp-abc"), "hidden");
		await symlink("server.properties", join(root, "link"));

		const { entries } = await files.list("");
		expect(entries.map((e) => [e.name, e.type])).toEqual([
			["world", "directory"],
			["link", "symlink"],
			["server.properties", "file"],
		]);
		expect(entries.find((e) => e.name === "server.properties")).toMatchObject({
			editable: true,
			mode: "644",
			path: "server.properties",
			size: 8,
		});

		const level = await files.stat("world/level.dat");
		expect(level).toMatchObject({ editable: false, path: "world/level.dat" });
		expect((await files.stat("link")).type).toBe("symlink");

		expect(await files.readText("server.properties")).toEqual({
			content: "motd=hi\n",
			size: 8,
		});
		expect(await files.readChunk("world/level.dat", 1, 2)).toEqual({
			bytesRead: 2,
			data: Buffer.from([0, 2]).toString("base64"),
			eof: false,
			size: 4,
		});
		expect(await files.readChunk("world/level.dat", 3, 100)).toMatchObject({
			bytesRead: 1,
			eof: true,
		});
	});

	test("read errors keep their RPC codes", async () => {
		const files = new FileManager(root, () => null);
		await mkdir(join(root, "dir"));
		const code = (promise: Promise<unknown>) =>
			promise.then(
				() => "ok",
				(error: { code?: string }) => error.code
			);
		expect(await code(files.readText("dir"))).toBe("invalid_path");
		expect(await code(files.readChunk("dir", 0, 10))).toBe("invalid_path");
		expect(await code(files.list("missing"))).toBe("not_found");
		expect(await code(files.readText("missing.txt"))).toBe("not_found");
		await writeFile(join(root, "file.txt"), "x");
		expect(await code(files.list("file.txt"))).toBe("invalid_path");
		await writeFile(join(root, "big.log"), Buffer.alloc(5 * 1024 * 1024 + 1));
		expect(await code(files.readText("big.log"))).toBe("too_large");
	});

	test("a FIFO swapped in for a file does not hang the read", async () => {
		const files = new FileManager(root, () => null);
		Bun.spawnSync(["mkfifo", join(root, "pipe")]);
		const error = await files.readText("pipe").catch((e: unknown) => e);
		expect((error as { code?: string }).code).toBe("invalid_path");
		expect((await files.stat("pipe")).editable).toBe(false);
	});

	test.skipIf(!isRoot)(
		"as root, reads run as the owner: root-only host files stay unreadable",
		async () => {
			const host = join(base, "host");
			await mkdir(host, { mode: 0o700 });
			await writeFile(join(host, "env"), HOST_SECRET, { mode: 0o600 });
			await symlink(host, join(root, "evil"));
			const files = new FileManager(root, () => OWNER);
			// The realpath check already refuses the escaping link...
			const refused = await files
				.readText("evil/env")
				.catch((e: { code?: string }) => e.code);
			expect(refused).toBe("invalid_path");
		}
	);

	test.skipIf(!isRoot)(
		"race regression: flipping a directory to a symlink never leaks host files",
		async () => {
			const host = join(base, "host");
			await mkdir(host, { mode: 0o700 });
			await writeFile(join(host, "env"), HOST_SECRET, { mode: 0o600 });
			const real = join(root, "dir");
			const parked = join(root, "dir.real");
			await mkdir(real);
			await writeFile(join(real, "env"), "in-data");
			await chown(real, OWNER.uid, OWNER.gid);
			await chown(join(real, "env"), OWNER.uid, OWNER.gid);
			const link = join(root, "dir.link");
			await symlink(host, link);
			// Game code (another process) swaps `dir` between the real directory
			// and a symlink to a root-only host directory as fast as it can.
			const flipper = Bun.spawn(
				[
					process.execPath,
					"-e",
					`const fs = require("node:fs");
const [real, parked, link] = process.argv.slice(1);
for (;;) {
	try {
		fs.renameSync(real, parked);
		fs.renameSync(link, real);
		fs.renameSync(real, link);
		fs.renameSync(parked, real);
	} catch {}
}`,
					real,
					parked,
					link,
				],
				{ stderr: "ignore", stdout: "ignore" }
			);
			const files = new FileManager(root, () => OWNER);
			const seen = new Set<string>();
			let next = 0;
			const reads = [
				async () => (await files.readText("dir/env")).content,
				async () =>
					Buffer.from(
						(await files.readChunk("dir/env", 0, 1024)).data,
						"base64"
					).toString("utf8"),
				async () => JSON.stringify(await files.list("dir")),
				async () => JSON.stringify(await files.stat("dir/env")),
			];
			const worker = async () => {
				while (next < RACE_READS) {
					const read = reads[next % reads.length] as () => Promise<string>;
					next += 1;
					try {
						seen.add(await read());
					} catch (error) {
						seen.add(`error:${(error as { code?: string }).code}`);
					}
				}
			};
			try {
				await Promise.all(Array.from({ length: RACE_CONCURRENCY }, worker));
			} finally {
				flipper.kill("SIGKILL");
				await flipper.exited;
			}
			const leaked = [...seen].filter((value) =>
				value.includes("host-secret-value")
			);
			expect(leaked).toEqual([]);
			// The data-dir copy was read at least once, so the race was live.
			expect(seen.has("in-data")).toBe(true);
		},
		RACE_TIMEOUT_MS
	);
});
