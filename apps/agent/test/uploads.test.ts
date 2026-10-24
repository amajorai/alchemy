import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	mkdir,
	readdir,
	readFile,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { FileManager } from "../src/fs";
import { UploadManager } from "../src/uploads";
import { tempDir } from "./helpers";

let root = "";
let cleanup: () => Promise<void> = async () => undefined;
let uploads: UploadManager;

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	root = join(t.dir, "data");
	await mkdir(root);
	uploads = new UploadManager(new FileManager(root, () => null));
});
afterEach(async () => {
	await uploads.close();
	await cleanup();
});

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("uploads", () => {
	test("chunks written out of order, atomically renamed on end", async () => {
		await writeFile(join(root, "plugin.jar"), "old contents");
		const { uploadId } = await uploads.begin("plugin.jar", 11);
		await uploads.chunk(uploadId, 6, b64("world"));
		// Target untouched until the upload ends.
		expect(await readFile(join(root, "plugin.jar"), "utf8")).toBe(
			"old contents"
		);
		expect(
			(await readdir(root)).some((n) => n.includes(".alchemy-upload-"))
		).toBe(true);
		await uploads.chunk(uploadId, 0, b64("hello "));
		await uploads.chunk(uploadId, 0, b64("hello ")); // retried chunk is idempotent
		await uploads.end(uploadId);
		expect(await readFile(join(root, "plugin.jar"), "utf8")).toBe(
			"hello world"
		);
		expect(await readdir(root)).toEqual(["plugin.jar"]);
	});

	test("incomplete upload is rejected, oversize chunk refused", async () => {
		const { uploadId } = await uploads.begin("mods/a.bin", 10);
		await uploads.chunk(uploadId, 0, b64("12345"));
		const tooBig = await uploads
			.chunk(uploadId, 8, b64("xyz"))
			.catch((e: unknown) => e);
		expect((tooBig as { code: string }).code).toBe("too_large");
		const incomplete = await uploads.end(uploadId).catch((e: unknown) => e);
		expect((incomplete as { code: string }).code).toBe("invalid_params");
		await uploads.abort(uploadId);
		expect(await readdir(join(root, "mods"))).toEqual([]);
	});

	test("abort and expiry remove temp files; unsafe paths rejected", async () => {
		const { uploadId } = await uploads.begin("x.txt", 3);
		await uploads.abort(uploadId);
		expect(await readdir(root)).toEqual([]);
		const again = await uploads
			.chunk(uploadId, 0, b64("abc"))
			.catch((e: unknown) => e);
		expect((again as { code: string }).code).toBe("not_found");

		const stale = await uploads.begin("y.txt", 3);
		await uploads.expire(Date.now() + 2 * 60 * 60 * 1000);
		expect(existsSync(join(root, "y.txt"))).toBe(false);
		expect(await readdir(root)).toEqual([]);
		const gone = await uploads.end(stale.uploadId).catch((e: unknown) => e);
		expect((gone as { code: string }).code).toBe("not_found");

		const escaped = await uploads
			.begin("../evil.txt", 1)
			.catch((e: unknown) => e);
		expect((escaped as { code: string }).code).toBe("invalid_path");
	});

	test("streaming upload: no preallocation, final size on end", async () => {
		const { uploadId } = await uploads.begin("mods/pack.jar", 1024, true);
		const temp = (await readdir(join(root, "mods"))).find((n) =>
			n.includes(".alchemy-upload-")
		);
		expect(temp).toBeDefined();
		expect((await readFile(join(root, "mods", temp as string))).length).toBe(0);
		await uploads.chunk(uploadId, 0, b64("hello "));
		await uploads.chunk(uploadId, 6, b64("stream"));
		const missing = await uploads.end(uploadId).catch((e: unknown) => e);
		expect((missing as { code: string }).code).toBe("invalid_params");
		const past = await uploads
			.chunk(uploadId, 1020, b64("too long"))
			.catch((e: unknown) => e);
		expect((past as { code: string }).code).toBe("too_large");
		const overCap = await uploads.end(uploadId, 2048).catch((e: unknown) => e);
		expect((overCap as { code: string }).code).toBe("too_large");
		const gap = await uploads.end(uploadId, 20).catch((e: unknown) => e);
		expect((gap as { code: string }).code).toBe("invalid_params");
		await uploads.end(uploadId, 12);
		expect(await readFile(join(root, "mods/pack.jar"), "utf8")).toBe(
			"hello stream"
		);
		expect(await readdir(join(root, "mods"))).toEqual(["pack.jar"]);
	});

	test("streaming upload truncates bytes written past the final size", async () => {
		const { uploadId } = await uploads.begin("t.bin", 100, true);
		await uploads.chunk(uploadId, 0, b64("0123456789"));
		await uploads.end(uploadId, 4);
		expect(await readFile(join(root, "t.bin"), "utf8")).toBe("0123");
	});

	test("fixed-size upload rejects a mismatching final size", async () => {
		const { uploadId } = await uploads.begin("f.txt", 3);
		await uploads.chunk(uploadId, 0, b64("abc"));
		const mismatch = await uploads.end(uploadId, 2).catch((e: unknown) => e);
		expect((mismatch as { code: string }).code).toBe("invalid_params");
		await uploads.end(uploadId, 3);
		expect(await readFile(join(root, "f.txt"), "utf8")).toBe("abc");
	});

	test("sweeps stale temp files, keeping active and recent ones", async () => {
		const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
		await mkdir(join(root, "a/b"), { recursive: true });
		const staleTop = join(root, "world.zip.alchemy-upload-AAAA");
		const staleDeep = join(root, "a/b/mod.jar.alchemy-upload-BBBB");
		const recent = join(root, "a/new.jar.alchemy-upload-CCCC");
		const unrelated = join(root, "a/notes.txt");
		for (const path of [staleTop, staleDeep, recent, unrelated]) {
			await writeFile(path, "x");
		}
		for (const path of [staleTop, staleDeep, unrelated]) {
			await utimes(path, old, old);
		}
		const { uploadId } = await uploads.begin("active.bin", 1);
		const activeTemp = (await readdir(root)).find((n) =>
			n.startsWith("active.bin.alchemy-upload-")
		) as string;
		await utimes(join(root, activeTemp), old, old);
		// Symlinks are never followed out of the data root.
		const outside = join(root, "..", "outside");
		await mkdir(outside, { recursive: true });
		const outsideTemp = join(outside, "x.alchemy-upload-DDDD");
		await writeFile(outsideTemp, "x");
		await utimes(outsideTemp, old, old);
		await symlink(outside, join(root, "link"));

		expect(await uploads.sweepStaleTemps()).toBe(2);
		expect(existsSync(staleTop)).toBe(false);
		expect(existsSync(staleDeep)).toBe(false);
		expect(existsSync(recent)).toBe(true);
		expect(existsSync(unrelated)).toBe(true);
		expect(existsSync(join(root, activeTemp))).toBe(true);
		expect(existsSync(outsideTemp)).toBe(true);
		await uploads.chunk(uploadId, 0, b64("z"));
		await uploads.end(uploadId);
		expect(await readFile(join(root, "active.bin"), "utf8")).toBe("z");
	});
});
