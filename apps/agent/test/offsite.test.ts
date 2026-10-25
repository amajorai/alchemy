import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planMultipartParts } from "@alchemy/shared/backups-offsite";
import type { AgentEvent } from "@alchemy/shared/protocol";
import type { Server } from "bun";
import { BackupManager } from "../src/backups";
import type { GameManager } from "../src/game";
import { assertTransferUrl, lowPriorityPrefix } from "../src/transfer";
import { tempDir, waitFor } from "./helpers";

const MIB = 1024 * 1024;
const HTTP_503 = /HTTP 503/;
const PART = planMultipartParts(0).partSizeBytes;

let base = "";
let cleanup: () => Promise<void> = async () => undefined;
let events: AgentEvent[] = [];
let stub: Server<unknown> | null = null;

const fakeGame = {
	config: { gameId: "minecraft-java" },
	isRunning: false,
} as unknown as GameManager;

function manager(options: { insecure?: boolean } = {}) {
	return new BackupManager({
		allowInsecureTransfers: options.insecure ?? true,
		backupDir: join(base, "backups"),
		dataDir: join(base, "data"),
		emit: (event) => events.push(event),
		game: fakeGame,
		reserveVolumeShare: false,
		uploadRetryBaseMs: 10,
	});
}

/** A ready local backup of `size` deterministic bytes. */
async function seedBackup(id: string, size: number): Promise<Buffer> {
	const bytes = Buffer.alloc(size);
	for (let i = 0; i < size; i += 1) {
		bytes[i] = (i * 31 + 7) % 251;
	}
	await mkdir(join(base, "backups"), { recursive: true });
	await writeFile(join(base, "backups", `${id}.tar.gz`), bytes);
	await writeFile(
		join(base, "backups", `${id}.json`),
		JSON.stringify({
			createdAt: 1,
			id,
			name: "Seed",
			sizeBytes: size,
			status: "ready",
		})
	);
	return bytes;
}

interface Received {
	body: Buffer;
	contentLength: string | null;
	partNumber: number;
	transferEncoding: string | null;
}

/** S3-like UploadPart stub; `failFirst` answers 500 to the first attempt of those parts. */
function startStub(failFirst = new Set<number>()): {
	received: Received[];
	url: (partNumber: number) => string;
} {
	const received: Received[] = [];
	const attempts = new Map<number, number>();
	stub = Bun.serve({
		fetch: async (req) => {
			const url = new URL(req.url);
			const partNumber = Number(url.searchParams.get("partNumber"));
			const attempt = (attempts.get(partNumber) ?? 0) + 1;
			attempts.set(partNumber, attempt);
			const body = Buffer.from(await req.arrayBuffer());
			if (failFirst.has(partNumber) && attempt === 1) {
				return new Response("<Error><Code>InternalError</Code></Error>", {
					status: 500,
				});
			}
			received.push({
				body,
				contentLength: req.headers.get("content-length"),
				partNumber,
				transferEncoding: req.headers.get("transfer-encoding"),
			});
			const etag = `"${createHash("md5").update(body).digest("hex")}"`;
			return new Response(null, { headers: { ETag: etag }, status: 200 });
		},
		hostname: "127.0.0.1",
		port: 0,
	});
	const { port } = stub;
	return {
		received,
		url: (partNumber) =>
			`http://127.0.0.1:${port}/bucket/key?partNumber=${partNumber}&uploadId=u1&X-Amz-Signature=abc`,
	};
}

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	events = [];
	await mkdir(join(base, "data"), { recursive: true });
});
afterEach(async () => {
	stub?.stop(true);
	stub = null;
	await cleanup();
});

describe("backup.upload", () => {
	test("PUTs exact byte ranges with Content-Length and returns quoted ETags", async () => {
		const size = PART + 3 * MIB + 17;
		const bytes = await seedBackup("bk_up1", size);
		const { received, url } = startStub(new Set([2]));
		const result = await manager().upload({
			id: "bk_up1",
			partSizeBytes: PART,
			parts: [
				{ partNumber: 1, url: url(1) },
				{ partNumber: 2, url: url(2) },
			],
		});
		expect(result.sizeBytes).toBe(size);
		expect(result.parts.map((part) => part.partNumber)).toEqual([1, 2]);
		const byPart = new Map(received.map((r) => [r.partNumber, r]));
		const first = byPart.get(1);
		const second = byPart.get(2);
		expect(first?.body.equals(bytes.subarray(0, PART))).toBe(true);
		expect(second?.body.equals(bytes.subarray(PART))).toBe(true);
		expect(first?.contentLength).toBe(String(PART));
		expect(second?.contentLength).toBe(String(size - PART));
		expect(first?.transferEncoding).toBeNull();
		for (const part of result.parts) {
			const body = byPart.get(part.partNumber)?.body ?? Buffer.alloc(0);
			expect(part.etag).toBe(
				`"${createHash("md5").update(body).digest("hex")}"`
			);
		}
	});

	test("refuses a part size that does not match the plan", async () => {
		await seedBackup("bk_up2", 1024);
		const { url } = startStub();
		await expect(
			manager().upload({
				id: "bk_up2",
				partSizeBytes: PART * 2,
				parts: [{ partNumber: 1, url: url(1) }],
			})
		).rejects.toMatchObject({ code: "invalid_params" });
		await expect(
			manager().upload({
				id: "bk_up2",
				partSizeBytes: PART,
				parts: [{ partNumber: 2, url: url(2) }],
			})
		).rejects.toMatchObject({ code: "invalid_params" });
	});

	test("refuses plain http URLs unless insecure transfers are allowed", async () => {
		await seedBackup("bk_up3", 1024);
		const { url } = startStub();
		await expect(
			manager({ insecure: false }).upload({
				id: "bk_up3",
				partSizeBytes: PART,
				parts: [{ partNumber: 1, url: url(1) }],
			})
		).rejects.toMatchObject({ code: "invalid_params" });
	});

	test("fails after exhausting retries", async () => {
		await seedBackup("bk_up4", 1024);
		stub = Bun.serve({
			fetch: () => new Response("nope", { status: 503 }),
			hostname: "127.0.0.1",
			port: 0,
		});
		await expect(
			manager().upload({
				id: "bk_up4",
				partSizeBytes: PART,
				parts: [
					{
						partNumber: 1,
						url: `http://127.0.0.1:${stub.port}/k?partNumber=1`,
					},
				],
			})
		).rejects.toThrow(HTTP_503);
	});
});

describe("backup.fetch", () => {
	function serveArchive(bytes: Buffer): string {
		stub = Bun.serve({
			fetch: () => new Response(bytes),
			hostname: "127.0.0.1",
			port: 0,
		});
		return `http://127.0.0.1:${stub.port}/bucket/srv/bk_f.tar.gz?X-Amz-Signature=x`;
	}

	test("downloads, verifies and registers the backup", async () => {
		const bytes = Buffer.from("remote archive bytes".repeat(1000));
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const url = serveArchive(bytes);
		const backup = await manager().fetch({
			createdAt: 1234,
			id: "bk_fetch1",
			name: "Nightly",
			scheduleId: "sch_1",
			sha256,
			sizeBytes: bytes.length,
			url,
		});
		expect(backup).toMatchObject({
			createdAt: 1234,
			id: "bk_fetch1",
			name: "Nightly",
			scheduleId: "sch_1",
			sha256,
			sizeBytes: bytes.length,
			status: "ready",
		});
		const stored = await readFile(join(base, "backups", "bk_fetch1.tar.gz"));
		expect(stored.equals(bytes)).toBe(true);
		expect(events.at(-1)).toMatchObject({
			backup: { id: "bk_fetch1", status: "ready" },
			event: "backup",
		});
		await expect(
			manager().fetch({
				createdAt: 1,
				id: "bk_fetch1",
				name: "Again",
				sizeBytes: bytes.length,
				url,
			})
		).rejects.toMatchObject({ code: "already_exists" });
	});

	test("rejects a checksum mismatch and leaves nothing behind", async () => {
		const bytes = Buffer.from("tampered".repeat(500));
		const url = serveArchive(bytes);
		await expect(
			manager().fetch({
				createdAt: 1,
				id: "bk_fetch2",
				name: "Bad",
				sha256: "0".repeat(64),
				sizeBytes: bytes.length,
				url,
			})
		).rejects.toMatchObject({ code: "invalid_params" });
		expect(await readdir(join(base, "backups"))).toEqual([]);
	});

	test("rejects a size mismatch", async () => {
		const bytes = Buffer.from("x".repeat(100));
		const url = serveArchive(bytes);
		await expect(
			manager().fetch({
				createdAt: 1,
				id: "bk_fetch3",
				name: "Short",
				sizeBytes: 50,
				url,
			})
		).rejects.toMatchObject({ code: "invalid_params" });
		expect(await readdir(join(base, "backups"))).toEqual([]);
	});

	test("refuses when the archive does not fit on the disk", async () => {
		const backups = new BackupManager({
			allowInsecureTransfers: true,
			backupDir: join(base, "backups"),
			dataDir: join(base, "data"),
			diskUsage: async () => ({
				freeBytes: 100,
				totalBytes: 1000,
				usedBytes: 900,
				usedPct: 90,
			}),
			emit: () => undefined,
			game: fakeGame,
		});
		await expect(
			backups.fetch({
				createdAt: 1,
				id: "bk_fetch4",
				name: "Big",
				sizeBytes: 500,
				url: "http://127.0.0.1:1/x",
			})
		).rejects.toMatchObject({ code: "disk_full" });
	});
});

describe("backup sha256", () => {
	test("a new backup records the sha256 of its archive", async () => {
		await writeFile(join(base, "data", "server.properties"), "motd=hi\n");
		const backups = manager();
		const created = await backups.create("With hash");
		const readyEvent = () =>
			events.find(
				(event) =>
					event.event === "backup" &&
					event.backup.id === created.id &&
					event.backup.status === "ready"
			);
		await waitFor(() => readyEvent() !== undefined, { timeoutMs: 5000 });
		const ready = readyEvent();
		const archive = await readFile(
			join(base, "backups", `${created.id}.tar.gz`)
		);
		expect(ready?.event === "backup" && ready.backup.sha256).toBe(
			createHash("sha256").update(archive).digest("hex")
		);
	});
});

describe("transfer URLs", () => {
	test("https is always accepted, http only to private hosts in insecure mode", async () => {
		await expect(
			assertTransferUrl("https://fsn1.your-objectstorage.com/b/k", false)
		).resolves.toBeInstanceOf(URL);
		await expect(
			assertTransferUrl("http://127.0.0.1:9000/b/k", false)
		).rejects.toMatchObject({ code: "invalid_params" });
		await expect(
			assertTransferUrl("http://127.0.0.1:9000/b/k", true)
		).resolves.toBeInstanceOf(URL);
		await expect(
			assertTransferUrl("http://8.8.8.8/b/k", true)
		).rejects.toMatchObject({ code: "invalid_params" });
		await expect(
			assertTransferUrl("https://user:pw@example.com/k", false)
		).rejects.toMatchObject({ code: "invalid_params" });
	});

	test("the low-priority prefix uses nice and ionice when present", () => {
		expect(lowPriorityPrefix((bin) => `/usr/bin/${bin}`)).toEqual([
			"/usr/bin/nice",
			"-n",
			"10",
			"/usr/bin/ionice",
			"-c",
			"2",
			"-n",
			"7",
		]);
		expect(lowPriorityPrefix(() => null)).toEqual([]);
	});
});
