import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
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
});
