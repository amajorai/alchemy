import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARCHIVE_MAX_ENTRIES } from "@alchemy/shared/protocol";
import {
	extractLimits,
	parseTarListingSize,
	scanTar,
	scanZip,
} from "../src/archive-scan";
import { FileManager } from "../src/fs";
import { exec } from "../src/util";
import { tempDir } from "./helpers";

let base = "";
let root = "";
let cleanup: () => Promise<void> = async () => undefined;
let files: FileManager;

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	root = join(base, "data");
	await mkdir(root);
	files = new FileManager(root, () => null);
});
afterEach(() => cleanup());

const GIB = 1024 ** 3;
const LIMITS = { maxBytes: 50 * GIB, maxEntries: ARCHIVE_MAX_ENTRIES };

interface CraftedEntry {
	name: string;
	size: number;
}

/**
 * Build a zip whose central directory claims arbitrary sizes (no file data:
 * the guard must decide from the directory alone). Sizes >= 4 GiB use a
 * ZIP64 extra field; `zip64` adds ZIP64 end records, `claimEntries` overrides
 * the entry count they claim.
 */
function craftDirectoryZip(
	entries: CraftedEntry[],
	options: { claimEntries?: number; zip64?: boolean } = {}
): Uint8Array {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const name = Buffer.from(entry.name);
		const big = entry.size >= 0xff_ff_ff_ff;
		const extra = Buffer.alloc(big ? 12 : 0);
		if (big) {
			extra.writeUInt16LE(0x00_01, 0);
			extra.writeUInt16LE(8, 2);
			extra.writeBigUInt64LE(BigInt(entry.size), 4);
		}
		const header = Buffer.alloc(46);
		header.writeUInt32LE(0x02_01_4b_50, 0);
		header.writeUInt16LE(45, 4);
		header.writeUInt16LE(45, 6);
		header.writeUInt16LE(8, 10); // deflate
		header.writeUInt32LE(100, 20); // compressed size
		header.writeUInt32LE(big ? 0xff_ff_ff_ff : entry.size, 24);
		header.writeUInt16LE(name.length, 28);
		header.writeUInt16LE(extra.length, 30);
		chunks.push(header, name, extra);
	}
	const directory = Buffer.concat(chunks);
	const claimed = options.claimEntries ?? entries.length;
	const tail: Buffer[] = [];
	if (options.zip64) {
		const record = Buffer.alloc(56);
		record.writeUInt32LE(0x06_06_4b_50, 0);
		record.writeBigUInt64LE(44n, 4);
		record.writeBigUInt64LE(BigInt(claimed), 24);
		record.writeBigUInt64LE(BigInt(claimed), 32);
		record.writeBigUInt64LE(BigInt(directory.length), 40);
		record.writeBigUInt64LE(0n, 48);
		const locator = Buffer.alloc(20);
		locator.writeUInt32LE(0x07_06_4b_50, 0);
		locator.writeBigUInt64LE(BigInt(directory.length), 8);
		locator.writeUInt32LE(1, 16);
		tail.push(record, locator);
	}
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06_05_4b_50, 0);
	const count16 = options.zip64 ? 0xff_ff : claimed;
	eocd.writeUInt16LE(count16, 8);
	eocd.writeUInt16LE(count16, 10);
	eocd.writeUInt32LE(options.zip64 ? 0xff_ff_ff_ff : directory.length, 12);
	eocd.writeUInt32LE(options.zip64 ? 0xff_ff_ff_ff : 0, 16);
	return Buffer.concat([directory, ...tail, eocd]);
}

async function pythonZip(path: string, members: Record<string, string>) {
	const script = `
import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for name, data in json.loads(sys.argv[2]).items():
        z.writestr(name, data)
`;
	const result = await exec([
		"python3",
		"-I",
		"-c",
		script,
		path,
		JSON.stringify(members),
	]);
	expect(result.code).toBe(0);
}

const codeOf = (error: unknown) => (error as { code?: string }).code;

describe("zip central directory guard", () => {
	test("a directory claiming 60 GiB is rejected before extraction", async () => {
		const bomb = craftDirectoryZip(
			[
				{ name: "a.bin", size: 30 * GIB },
				{ name: "b.bin", size: 30 * GIB },
			],
			{ zip64: true }
		);
		await writeFile(join(root, "bomb.zip"), bomb);
		const totals = await scanZip(join(root, "bomb.zip"), {
			maxBytes: Number.MAX_SAFE_INTEGER,
			maxEntries: 10,
		});
		expect(totals).toEqual({ entries: 2, uncompressedBytes: 60 * GIB });
		const error = await scanZip(join(root, "bomb.zip"), LIMITS).catch(
			(e: unknown) => e
		);
		expect(codeOf(error)).toBe("too_large");
		const viaRpc = await files
			.extract("bomb.zip", "out")
			.catch((e: unknown) => e);
		expect(codeOf(viaRpc)).toBe("too_large");
		expect(existsSync(join(root, "out"))).toBe(true);
		expect(await readdir(join(root, "out"))).toEqual([]);
		expect(
			(await readdir(root)).some((n) => n.includes(".alchemy-extract-"))
		).toBe(false);
	});

	test("many small entries add up (32-bit sizes, plain EOCD)", async () => {
		const zip = craftDirectoryZip(
			Array.from({ length: 20 }, (_, i) => ({
				name: `f${i}.bin`,
				size: 3 * GIB,
			}))
		);
		await writeFile(join(root, "sum.zip"), zip);
		const error = await scanZip(join(root, "sum.zip"), LIMITS).catch(
			(e: unknown) => e
		);
		expect(codeOf(error)).toBe("too_large");
	});

	test("too many entries is rejected from the claimed count alone", async () => {
		const zip = craftDirectoryZip([{ name: "x", size: 1 }], {
			claimEntries: ARCHIVE_MAX_ENTRIES + 1,
			zip64: true,
		});
		await writeFile(join(root, "many.zip"), zip);
		const error = await files.extract("many.zip", "").catch((e: unknown) => e);
		expect(codeOf(error)).toBe("too_large");
		expect((error as Error).message).toContain("entries");

		const counted = craftDirectoryZip(
			Array.from({ length: 12 }, (_, i) => ({ name: `n${i}`, size: 1 }))
		);
		await writeFile(join(root, "counted.zip"), counted);
		const limited = await scanZip(join(root, "counted.zip"), {
			maxBytes: GIB,
			maxEntries: 11,
		}).catch((e: unknown) => e);
		expect(codeOf(limited)).toBe("too_large");
	});

	test("a valid small zip passes with exact totals and extracts", async () => {
		await pythonZip(join(root, "ok.zip"), {
			"a.txt": "hello",
			"dir/b.txt": "x".repeat(1000),
		});
		expect(await scanZip(join(root, "ok.zip"), LIMITS)).toEqual({
			entries: 2,
			uncompressedBytes: 1005,
		});
		await files.extract("ok.zip", "out");
		expect(await readFile(join(root, "out/dir/b.txt"), "utf8")).toHaveLength(
			1000
		);
	});

	test("self-extracting style prefixes still parse", async () => {
		await pythonZip(join(base, "plain.zip"), { "a.txt": "abc" });
		const plain = await readFile(join(base, "plain.zip"));
		await writeFile(
			join(root, "sfx.zip"),
			Buffer.concat([Buffer.alloc(4096, 7), plain])
		);
		expect(await scanZip(join(root, "sfx.zip"), LIMITS)).toEqual({
			entries: 1,
			uncompressedBytes: 3,
		});
	});

	test("garbage is not a zip", async () => {
		await writeFile(join(root, "junk.zip"), Buffer.alloc(5000, 1));
		const error = await scanZip(join(root, "junk.zip"), LIMITS).catch(
			(e: unknown) => e
		);
		expect(codeOf(error)).toBe("invalid_params");
	});
});

describe("tar listing guard", () => {
	test("parses GNU tar -tv size columns", () => {
		expect(
			parseTarListingSize(
				"-rw-r--r-- user/group    1234 2026-10-23 12:00 world/level dat"
			)
		).toBe(1234);
		expect(
			parseTarListingSize("crw-r--r-- root/root  8,1 2026-10-23 12:00 dev")
		).toBe(0);
		expect(parseTarListingSize("garbage")).toBe(0);
	});

	test("tgz totals, limits and extraction", async () => {
		const src = join(base, "src");
		await mkdir(join(src, "world"), { recursive: true });
		await writeFile(join(src, "world/level.dat"), "x".repeat(4096));
		await writeFile(join(src, "server.properties"), "motd=hi");
		const archive = join(root, "world.tgz");
		const created = await exec(["tar", "-czf", archive, "-C", src, "."]);
		expect(created.code).toBe(0);
		const totals = await scanTar(archive, LIMITS);
		expect(totals.uncompressedBytes).toBe(4096 + 7);
		// ".", "./world", 2 files
		expect(totals.entries).toBe(4);
		const tooBig = await scanTar(archive, {
			maxBytes: 4000,
			maxEntries: 100,
		}).catch((e: unknown) => e);
		expect(codeOf(tooBig)).toBe("too_large");
		const tooMany = await scanTar(archive, {
			maxBytes: GIB,
			maxEntries: 2,
		}).catch((e: unknown) => e);
		expect(codeOf(tooMany)).toBe("too_large");
		await files.extract("world.tgz", "restored");
		expect(
			await readFile(join(root, "restored/server.properties"), "utf8")
		).toBe("motd=hi");
	});

	test("unreadable tar", async () => {
		await writeFile(join(root, "bad.tar"), "definitely not a tar");
		const error = await scanTar(join(root, "bad.tar"), LIMITS).catch(
			(e: unknown) => e
		);
		expect(codeOf(error)).toBe("invalid_params");
	});
});

test("extract limits follow free disk space", async () => {
	const limits = await extractLimits(root);
	expect(limits.maxEntries).toBe(ARCHIVE_MAX_ENTRIES);
	expect(limits.maxBytes).toBeGreaterThan(0);
	expect(limits.maxBytes).toBeLessThanOrEqual(50 * GIB);
});
