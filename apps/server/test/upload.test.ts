import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { MAX_CONCURRENT_UPLOADS_PER_USER } from "@alchemy/shared/api";
import { FILE_CHUNK_BYTES } from "@alchemy/shared/protocol";
import mongoose from "mongoose";

import { UploadSlots } from "../src/lib/upload-slots";
import { uploadMultipart } from "../src/routes/multipart-upload";
import type { TunnelHub } from "../src/tunnel/hub";
import { createGameServer, createTestApp, createUser } from "./helpers/app";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";

interface RpcCall {
	method: string;
	params: Record<string, unknown>;
}

/** Scripted agent: records RPCs, tracks in-flight chunk calls, can block chunks. */
function fakeAgent(options: { streaming?: boolean } = {}) {
	const calls: RpcCall[] = [];
	const files = new Map<string, Buffer[]>();
	let inFlight = 0;
	let maxInFlight = 0;
	let gate: Promise<void> | null = null;
	let open: (() => void) | null = null;
	let uploads = 0;
	const hub = {
		call: async (
			_serverId: string,
			method: string,
			params: Record<string, unknown>
		) => {
			calls.push({ method, params });
			switch (method) {
				case "fs.uploadBegin": {
					uploads += 1;
					const id = `u${uploads}`;
					files.set(id, []);
					return { uploadId: id };
				}
				case "fs.uploadChunk": {
					inFlight += 1;
					maxInFlight = Math.max(maxInFlight, inFlight);
					try {
						await (gate ?? Bun.sleep(1));
						files
							.get(String(params.uploadId))
							?.push(Buffer.from(String(params.data), "base64"));
					} finally {
						inFlight -= 1;
					}
					return { ok: true };
				}
				default:
					return { ok: true };
			}
		},
		connectedServerIds: () => [],
		hasFeature: (_id: string, feature: string) =>
			feature === "streaming-upload" && options.streaming !== false,
		isConnected: () => true,
	};
	return {
		block() {
			gate = new Promise<void>((resolve) => {
				open = resolve;
			});
		},
		calls,
		files,
		hub: hub as unknown as TunnelHub,
		get maxInFlight() {
			return maxInFlight;
		},
		release() {
			gate = null;
			open?.();
		},
	};
}

function multipart(files: { name: string; size: number }[]) {
	const form = new FormData();
	for (const file of files) {
		const bytes = new Uint8Array(file.size);
		for (let i = 0; i < bytes.length; i += 1) {
			bytes[i] = i % 251;
		}
		form.append("files", new File([bytes], file.name));
	}
	const request = new Request("http://upload.test", {
		body: form,
		method: "POST",
	});
	return {
		body: request.body as ReadableStream<Uint8Array>,
		contentType: request.headers.get("content-type") ?? "",
	};
}

const MIB = 1024 * 1024;

describe("streaming multipart upload", () => {
	test("streams 3 files in order, one chunk in flight, exact sizes", async () => {
		const agent = fakeAgent();
		const { body, contentType } = multipart([
			{ name: "a.txt", size: 10 },
			{ name: "plugins/big.jar", size: 2.5 * MIB },
			{ name: "c.txt", size: 0 },
		]);
		const result = await uploadMultipart({
			body,
			contentType,
			dir: "data",
			hub: agent.hub,
			maxBytes: 10 * MIB,
			serverId: "s1",
			streaming: true,
		});
		expect(result.uploaded).toEqual([
			"data/a.txt",
			"data/plugins/big.jar",
			"data/c.txt",
		]);
		expect(result.total).toBe(10 + 2.5 * MIB);
		expect(agent.maxInFlight).toBe(1);
		const begins = agent.calls.filter((c) => c.method === "fs.uploadBegin");
		expect(begins.map((b) => b.params.streaming)).toEqual([true, true, true]);
		const big = agent.calls.filter(
			(c) => c.method === "fs.uploadChunk" && c.params.uploadId === "u2"
		);
		expect(big.map((c) => c.params.offset)).toEqual([
			0,
			FILE_CHUNK_BYTES,
			2 * FILE_CHUNK_BYTES,
			3 * FILE_CHUNK_BYTES,
			4 * FILE_CHUNK_BYTES,
		]);
		const ends = agent.calls.filter((c) => c.method === "fs.uploadEnd");
		expect(ends.map((e) => e.params.size)).toEqual([10, 2.5 * MIB, 0]);
		// RPC order per file: begin -> chunks -> end, files strictly sequential.
		const order = agent.calls.map((c) =>
			c.method === "fs.uploadChunk"
				? "chunk"
				: c.method.replace("fs.upload", "")
		);
		expect(order.indexOf("Begin", 1)).toBeGreaterThan(order.indexOf("End"));
		const received = Buffer.concat(agent.files.get("u2") ?? []);
		expect(received.byteLength).toBe(2.5 * MIB);
		expect(received[300]).toBe(300 % 251);
	});

	test("pre-v2 agents get exact sizes via a spooled temp file", async () => {
		const agent = fakeAgent({ streaming: false });
		const { body, contentType } = multipart([{ name: "x.bin", size: 700_000 }]);
		await uploadMultipart({
			body,
			contentType,
			dir: "",
			hub: agent.hub,
			maxBytes: 10 * MIB,
			serverId: "s1",
			streaming: false,
		});
		const begin = agent.calls.find((c) => c.method === "fs.uploadBegin");
		expect(begin?.params).toEqual({ path: "x.bin", size: 700_000 });
		expect(
			agent.calls.find((c) => c.method === "fs.uploadEnd")?.params
		).toEqual({
			uploadId: "u1",
		});
	});

	test("unsafe names and oversized uploads abort and reject", async () => {
		const agent = fakeAgent();
		const unsafe = multipart([
			{ name: "ok.txt", size: 5 },
			{ name: "../escape.txt", size: 5 },
		]);
		await expect(
			uploadMultipart({
				...unsafe,
				dir: "",
				hub: agent.hub,
				maxBytes: MIB,
				serverId: "s1",
				streaming: true,
			})
		).rejects.toMatchObject({ status: 400 });

		const tooBig = fakeAgent();
		const big = multipart([{ name: "big.bin", size: 2 * MIB }]);
		await expect(
			uploadMultipart({
				...big,
				dir: "",
				hub: tooBig.hub,
				maxBytes: MIB,
				serverId: "s1",
				streaming: true,
			})
		).rejects.toMatchObject({ code: "too_large", status: 413 });
		expect(tooBig.calls.some((c) => c.method === "fs.uploadAbort")).toBe(true);
		expect(tooBig.calls.some((c) => c.method === "fs.uploadEnd")).toBe(false);
	});

	test("upload slots cap per user", () => {
		const slots = new UploadSlots(2);
		const a = slots.acquire("u");
		const b = slots.acquire("u");
		expect(slots.acquire("u")).toBeNull();
		expect(slots.acquire("other")).not.toBeNull();
		a?.();
		a?.();
		expect(slots.inUse("u")).toBe(1);
		expect(slots.acquire("u")).not.toBeNull();
		b?.();
	});
});

let mongo: TestMongo | null = null;

beforeAll(async () => {
	mongo = await startTestMongo();
	if (mongo) {
		await createDb({ DATABASE_URL: mongo.uri });
		await syncIndexes();
	}
}, 300_000);

afterAll(async () => {
	if (mongo) {
		await closeDb();
		await mongo.stop();
	}
});

beforeEach(async () => {
	if (mongo) {
		await Promise.all([
			GameServer.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

describe("upload route (mongo)", () => {
	itMongo(
		"the fourth concurrent upload of a user gets 429 upload_limit",
		async () => {
			const agent = fakeAgent();
			const t = createTestApp({ hub: agent.hub });
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id);
			const path = `/api/servers/${server._id.toString()}/files/upload?path=`;
			const send = () => {
				const { body, contentType } = multipart([
					{ name: "f.bin", size: FILE_CHUNK_BYTES * 2 },
				]);
				return t.app.request(path, {
					body,
					duplex: "half",
					headers: { "content-type": contentType, "x-test-user": owner.id },
					method: "POST",
				});
			};
			t.login(owner);
			agent.block();
			const running = Array.from(
				{ length: MAX_CONCURRENT_UPLOADS_PER_USER },
				() => send()
			);
			for (let i = 0; i < 200; i += 1) {
				if (
					t.deps.uploads.inUse(owner.id) === MAX_CONCURRENT_UPLOADS_PER_USER
				) {
					break;
				}
				await Bun.sleep(10);
			}
			expect(t.deps.uploads.inUse(owner.id)).toBe(
				MAX_CONCURRENT_UPLOADS_PER_USER
			);
			const fourth = await send();
			expect(fourth.status).toBe(429);
			expect(
				((await fourth.json()) as { error: { code: string } }).error.code
			).toBe("upload_limit");
			agent.release();
			const done = await Promise.all(running);
			expect(done.map((r) => r.status)).toEqual([200, 200, 200]);
			expect(t.deps.uploads.inUse(owner.id)).toBe(0);
		}
	);
});
