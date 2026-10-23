import { type FileHandle, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { AgentError, isErrno, toAgentError } from "./errors";
import type { FileManager } from "./fs";
import { createLogger } from "./log";
import { createOwnedFile } from "./owned";
import { assertNotRoot } from "./paths";
import { randomId } from "./util";

const log = createLogger("uploads");

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024;
export const UPLOAD_TTL_MS = 60 * 60 * 1000;
const MAX_CONCURRENT_UPLOADS = 16;

interface Upload {
	/** Unique chunk offsets already written -> length (retries are idempotent). */
	chunks: Map<number, number>;
	handle: FileHandle;
	id: string;
	lastActivity: number;
	size: number;
	/** Serializes writes for this upload. */
	tail: Promise<unknown>;
	target: string;
	temp: string;
}

/** Chunked uploads: temp file written at offsets, size checked, atomically renamed. */
export class UploadManager {
	private readonly files: FileManager;
	private readonly uploads = new Map<string, Upload>();
	private readonly sweeper: ReturnType<typeof setInterval>;
	private readonly ttlMs: number;

	constructor(files: FileManager, ttlMs = UPLOAD_TTL_MS) {
		this.files = files;
		this.ttlMs = ttlMs;
		this.sweeper = setInterval(
			() => {
				this.expire().catch((error) => log.warn("sweep failed", error));
			},
			Math.min(60_000, ttlMs)
		);
		this.sweeper.unref?.();
	}

	get active(): number {
		return this.uploads.size;
	}

	async begin(path: string, size: number): Promise<{ uploadId: string }> {
		try {
			if (size > MAX_UPLOAD_BYTES) {
				throw new AgentError("too_large", "Uploads are limited to 20 GiB");
			}
			if (this.uploads.size >= MAX_CONCURRENT_UPLOADS) {
				throw new AgentError("busy", "Too many uploads in progress");
			}
			const target = await this.files.resolve(path);
			assertNotRoot(target, "replace");
			try {
				const st = await stat(target.abs);
				if (st.isDirectory()) {
					throw new AgentError("invalid_path", "Target is a directory");
				}
			} catch (error) {
				if (!isErrno(error, "ENOENT")) {
					throw error;
				}
			}
			await this.files.mkdirp(dirname(target.abs));
			const id = randomId(12);
			const temp = `${target.abs}.alchemy-upload-${id}`;
			const handle = await createOwnedFile(this.files.owner(), temp, size);
			this.uploads.set(id, {
				chunks: new Map(),
				handle,
				id,
				lastActivity: Date.now(),
				size,
				tail: Promise.resolve(),
				target: target.abs,
				temp,
			});
			return { uploadId: id };
		} catch (error) {
			throw toAgentError(error);
		}
	}

	private get(id: string): Upload {
		const upload = this.uploads.get(id);
		if (!upload) {
			throw new AgentError("not_found", "Unknown or expired upload");
		}
		upload.lastActivity = Date.now();
		return upload;
	}

	private serialize<T>(upload: Upload, fn: () => Promise<T>): Promise<T> {
		const result = upload.tail.then(fn, fn);
		upload.tail = result.catch(() => undefined);
		return result;
	}

	async chunk(id: string, offset: number, data: string): Promise<{ ok: true }> {
		const upload = this.get(id);
		return await this.serialize(upload, async () => {
			const bytes = Buffer.from(data, "base64");
			if (offset + bytes.length > upload.size) {
				throw new AgentError(
					"too_large",
					"Chunk extends past the declared upload size"
				);
			}
			let written = 0;
			while (written < bytes.length) {
				const { bytesWritten } = await upload.handle.write(
					bytes,
					written,
					bytes.length - written,
					offset + written
				);
				written += bytesWritten;
			}
			upload.chunks.set(offset, bytes.length);
			upload.lastActivity = Date.now();
			return { ok: true as const };
		}).catch((error: unknown) => {
			throw toAgentError(error);
		});
	}

	private received(upload: Upload): number {
		// Sum of the covered byte ranges (chunks may be retried / overlap).
		const ranges = [...upload.chunks.entries()].sort((a, b) => a[0] - b[0]);
		let covered = 0;
		let end = 0;
		for (const [start, length] of ranges) {
			const stop = start + length;
			if (stop <= end) {
				continue;
			}
			covered += stop - Math.max(start, end);
			end = stop;
		}
		return covered;
	}

	async end(id: string): Promise<{ ok: true }> {
		const upload = this.get(id);
		return await this.serialize(upload, async () => {
			const received = this.received(upload);
			if (received !== upload.size) {
				throw new AgentError(
					"invalid_params",
					`Upload incomplete: received ${received} of ${upload.size} bytes`
				);
			}
			await upload.handle.sync().catch(() => undefined);
			await upload.handle.close();
			this.uploads.delete(id);
			try {
				const st = await stat(upload.temp);
				if (st.size !== upload.size) {
					throw new AgentError("internal", "Upload size mismatch");
				}
				try {
					const existing = await stat(upload.target);
					if (existing.isDirectory()) {
						throw new AgentError(
							"already_exists",
							"A directory exists at the target path"
						);
					}
				} catch (error) {
					if (!isErrno(error, "ENOENT")) {
						throw error;
					}
				}
				await this.files.runOps([
					{ from: upload.temp, op: "rename", to: upload.target },
				]);
			} catch (error) {
				await this.removeTemp(upload.temp);
				throw error;
			}
			return { ok: true as const };
		}).catch((error: unknown) => {
			throw toAgentError(error);
		});
	}

	async abort(id: string): Promise<{ ok: true }> {
		const upload = this.uploads.get(id);
		if (!upload) {
			return { ok: true };
		}
		this.uploads.delete(id);
		await upload.tail;
		await upload.handle.close().catch(() => undefined);
		await this.removeTemp(upload.temp);
		return { ok: true };
	}

	private async removeTemp(temp: string): Promise<void> {
		await this.files
			.runOps([{ op: "remove", path: temp }])
			.catch((error) => log.warn("failed to remove upload temp file", error));
	}

	async expire(now = Date.now()): Promise<void> {
		for (const upload of [...this.uploads.values()]) {
			if (now - upload.lastActivity > this.ttlMs) {
				log.info("expiring stale upload", { id: upload.id });
				await this.abort(upload.id);
			}
		}
	}

	async close(): Promise<void> {
		clearInterval(this.sweeper);
		for (const id of [...this.uploads.keys()]) {
			await this.abort(id);
		}
	}
}
