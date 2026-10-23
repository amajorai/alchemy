import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FILE_CHUNK_BYTES } from "@alchemy/shared/protocol";
import { Busboy, type BusboyFileStream } from "@fastify/busboy";

import { ApiHttpError, badRequest } from "../lib/errors";
import type { TunnelHub } from "../tunnel/hub";
import {
	joinUploadPath,
	sanitizeUploadName,
	UploadPathError,
} from "./upload-paths";

/** Max files (and parts) per multipart request. */
export const MAX_UPLOAD_FILES = 100;

export interface MultipartUploadOptions {
	body: ReadableStream<Uint8Array>;
	contentType: string;
	/** Target directory relative to the data root ("" = root). */
	dir: string;
	hub: Pick<TunnelHub, "call">;
	/** Total bytes accepted per request. */
	maxBytes: number;
	serverId: string;
	signal?: AbortSignal;
	/**
	 * Agent supports `fs.uploadBegin { streaming: true }` (feature
	 * "streaming-upload"): parts are streamed straight through. Otherwise
	 * each part is spooled to a temp file to learn its exact size first.
	 */
	streaming: boolean;
}

export interface MultipartUploadResult {
	total: number;
	uploaded: string[];
}

const tooLarge = (maxBytes: number) =>
	new ApiHttpError(
		413,
		"too_large",
		`Uploads are limited to ${Math.round(maxBytes / 1024 ** 3)} GiB per request`
	);

function safeTarget(dir: string, name: string): string {
	try {
		return joinUploadPath(dir, sanitizeUploadName(name));
	} catch (error) {
		if (error instanceof UploadPathError) {
			throw badRequest(error.message);
		}
		throw error;
	}
}

/**
 * Sends a file to the agent in FILE_CHUNK_BYTES base64 chunks. `push`
 * resolves only once every full chunk has been acknowledged, so the caller
 * (which awaits it before reading more) gets real backpressure: at most one
 * chunk is in flight per upload.
 */
class ChunkSender {
	private readonly parts: Buffer[] = [];
	private buffered = 0;
	offset = 0;
	private readonly hub: Pick<TunnelHub, "call">;
	private readonly serverId: string;
	private readonly uploadId: string;

	constructor(
		hub: Pick<TunnelHub, "call">,
		serverId: string,
		uploadId: string
	) {
		this.hub = hub;
		this.serverId = serverId;
		this.uploadId = uploadId;
	}

	async push(chunk: Buffer): Promise<void> {
		this.parts.push(chunk);
		this.buffered += chunk.byteLength;
		while (this.buffered >= FILE_CHUNK_BYTES) {
			await this.send(this.take(FILE_CHUNK_BYTES));
		}
	}

	async flush(): Promise<void> {
		if (this.buffered > 0) {
			await this.send(this.take(this.buffered));
		}
	}

	private take(length: number): Buffer {
		const all = Buffer.concat(this.parts, this.buffered);
		const head = all.subarray(0, length);
		const rest = all.subarray(length);
		this.parts.length = 0;
		if (rest.byteLength > 0) {
			this.parts.push(Buffer.from(rest));
		}
		this.buffered = rest.byteLength;
		return head;
	}

	private async send(bytes: Buffer): Promise<void> {
		await this.hub.call(this.serverId, "fs.uploadChunk", {
			data: bytes.toString("base64"),
			offset: this.offset,
			uploadId: this.uploadId,
		});
		this.offset += bytes.byteLength;
	}
}

async function abortUpload(
	hub: Pick<TunnelHub, "call">,
	serverId: string,
	uploadId: string
): Promise<void> {
	await hub
		.call(serverId, "fs.uploadAbort", { uploadId })
		.catch(() => undefined);
}

/** Stream one part through (agent feature "streaming-upload"). */
async function streamPart(
	opts: MultipartUploadOptions,
	path: string,
	file: BusboyFileStream,
	remaining: number
): Promise<number> {
	const { hub, serverId } = opts;
	const { uploadId } = await hub.call(serverId, "fs.uploadBegin", {
		path,
		size: remaining,
		streaming: true,
	});
	const sender = new ChunkSender(hub, serverId, uploadId);
	let received = 0;
	try {
		for await (const chunk of file) {
			received += chunk.byteLength;
			if (received > remaining) {
				throw tooLarge(opts.maxBytes);
			}
			await sender.push(chunk as Buffer);
		}
		if (file.truncated) {
			throw tooLarge(opts.maxBytes);
		}
		await sender.flush();
		await hub.call(serverId, "fs.uploadEnd", { size: sender.offset, uploadId });
		return sender.offset;
	} catch (error) {
		await abortUpload(hub, serverId, uploadId);
		throw error;
	}
}

/** Pre-v2 agents need the exact size up front: spool the part to disk first. */
async function spoolPart(
	opts: MultipartUploadOptions,
	path: string,
	file: BusboyFileStream,
	remaining: number
): Promise<number> {
	const { hub, serverId } = opts;
	const dir = await mkdtemp(join(tmpdir(), "alchemy-upload-"));
	const temp = join(dir, "part");
	try {
		await pipeline(file, createWriteStream(temp, { mode: 0o600 }));
		const { size } = await stat(temp);
		if (file.truncated || size > remaining) {
			throw tooLarge(opts.maxBytes);
		}
		const { uploadId } = await hub.call(serverId, "fs.uploadBegin", {
			path,
			size,
		});
		const sender = new ChunkSender(hub, serverId, uploadId);
		try {
			const reader = Readable.fromWeb(
				Bun.file(temp).stream() as Parameters<typeof Readable.fromWeb>[0]
			);
			for await (const chunk of reader) {
				await sender.push(chunk as Buffer);
			}
			await sender.flush();
			await hub.call(serverId, "fs.uploadEnd", { uploadId });
		} catch (error) {
			await abortUpload(hub, serverId, uploadId);
			throw error;
		}
		return size;
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

/**
 * Parse a multipart/form-data body incrementally (F7a) and upload every
 * file part to the agent, one part at a time, without ever holding a
 * whole file in memory. Any error, a client abort or a busboy limit
 * aborts the current agent upload and rejects.
 */
export function uploadMultipart(
	opts: MultipartUploadOptions
): Promise<MultipartUploadResult> {
	const uploaded: string[] = [];
	let total = 0;
	let failure: unknown = null;
	let current: BusboyFileStream | null = null;
	let chain: Promise<void> = Promise.resolve();

	let busboy: ReturnType<typeof Busboy>;
	try {
		busboy = Busboy({
			headers: { "content-type": opts.contentType },
			limits: {
				fields: 0,
				fileSize: opts.maxBytes,
				files: MAX_UPLOAD_FILES,
				parts: MAX_UPLOAD_FILES + 1,
			},
			preservePath: true,
		});
	} catch {
		return Promise.reject(badRequest("Malformed multipart body"));
	}
	const input = Readable.fromWeb(
		opts.body as Parameters<typeof Readable.fromWeb>[0]
	);

	return new Promise<MultipartUploadResult>((resolve, reject) => {
		let settled = false;
		const fail = (error: unknown) => {
			if (failure) {
				return;
			}
			failure = error;
			input.unpipe(busboy);
			input.destroy();
			current?.destroy(
				error instanceof Error ? error : new Error(String(error))
			);
			// Let the in-flight part abort its agent upload before rejecting.
			chain.finally(() => {
				if (!settled) {
					settled = true;
					reject(failure);
				}
			});
		};
		const onAbort = () => fail(badRequest("Upload aborted by the client"));
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		busboy.on("file", (_field, stream, filename) => {
			// Errors surface through the async iterator; never as an unhandled event.
			stream.on("error", () => undefined);
			chain = chain.then(async () => {
				if (failure) {
					stream.resume();
					return;
				}
				current = stream;
				try {
					const path = safeTarget(opts.dir, filename);
					const remaining = opts.maxBytes - total;
					const size = opts.streaming
						? await streamPart(opts, path, stream, remaining)
						: await spoolPart(opts, path, stream, remaining);
					total += size;
					uploaded.push(path);
				} catch (error) {
					stream.resume();
					fail(error);
				} finally {
					current = null;
				}
			});
		});
		busboy.on("filesLimit", () =>
			fail(badRequest(`At most ${MAX_UPLOAD_FILES} files per upload`))
		);
		busboy.on("partsLimit", () =>
			fail(badRequest(`At most ${MAX_UPLOAD_FILES} files per upload`))
		);
		busboy.on("error", () => fail(badRequest("Malformed multipart body")));
		busboy.on("finish", () => {
			chain.then(() => {
				opts.signal?.removeEventListener("abort", onAbort);
				if (settled) {
					return;
				}
				if (failure) {
					settled = true;
					reject(failure);
					return;
				}
				if (uploaded.length === 0) {
					settled = true;
					reject(badRequest('No files in the "files" field'));
					return;
				}
				settled = true;
				resolve({ total, uploaded });
			});
		});
		input.on("error", (error) => fail(error));
		input.pipe(busboy);
	});
}
