import { type FileHandle, lstat, opendir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	UPLOAD_TEMP_MAX_AGE_MS,
	UPLOAD_TEMP_SWEEP_INTERVAL_MS,
} from "@alchemy/shared/protocol";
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
/** Marker in temp upload file names: `<target>.alchemy-upload-<id>`. */
export const UPLOAD_TEMP_MARKER = ".alchemy-upload-";
const SWEEP_MAX_DEPTH = 32;
const SWEEP_MAX_ENTRIES = 500_000;
const SWEEP_YIELD_EVERY = 1000;
const SWEEP_REMOVE_BATCH = 100;

const yieldToLoop = () =>
	new Promise<void>((resolve) => {
		setImmediate(resolve);
	});

interface Upload {
	/** Unique chunk offsets already written -> length (retries are idempotent). */
	chunks: Map<number, number>;
	handle: FileHandle;
	id: string;
	lastActivity: number;
	/** Declared size, or the byte cap of a streaming upload. */
	size: number;
	/** Size unknown up front (F7a): no preallocation, final size on end. */
	streaming: boolean;
	/** Serializes writes for this upload. */
	tail: Promise<unknown>;
	target: string;
	temp: string;
}

/**
 * Yield every regular file under `root` whose name carries the temp upload
 * marker. Symlinks are never followed; at most {@link SWEEP_MAX_DEPTH}
 * levels and {@link SWEEP_MAX_ENTRIES} entries are visited, yielding to the
 * event loop every {@link SWEEP_YIELD_EVERY} entries.
 */
async function* walkTempFiles(root: string): AsyncGenerator<string> {
	const stack: { depth: number; dir: string }[] = [{ depth: 0, dir: root }];
	let seen = 0;
	while (stack.length > 0 && seen <= SWEEP_MAX_ENTRIES) {
		const { depth, dir } = stack.pop() as { depth: number; dir: string };
		const handle = await opendir(dir).catch(() => null);
		if (!handle) {
			continue;
		}
		for await (const entry of handle) {
			seen += 1;
			if (seen > SWEEP_MAX_ENTRIES) {
				break;
			}
			if (seen % SWEEP_YIELD_EVERY === 0) {
				await yieldToLoop();
			}
			const path = join(dir, entry.name);
			const descend = entry.isDirectory() && depth < SWEEP_MAX_DEPTH;
			if (descend) {
				stack.push({ depth: depth + 1, dir: path });
			} else if (entry.isFile() && entry.name.includes(UPLOAD_TEMP_MARKER)) {
				yield path;
			}
		}
	}
}

/** Chunked uploads: temp file written at offsets, size checked, atomically renamed. */
export class UploadManager {
	private readonly files: FileManager;
	private readonly uploads = new Map<string, Upload>();
	private readonly sweeper: ReturnType<typeof setInterval>;
	private tempSweeper: ReturnType<typeof setInterval> | null = null;
	private sweeping: Promise<number> | null = null;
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

	/**
	 * Start an upload into `<path>.alchemy-upload-<id>`. A fixed-size upload
	 * preallocates `size` bytes; a `streaming` one treats `size` as the
	 * maximum and learns the final size in {@link end}.
	 */
	async begin(
		path: string,
		size: number,
		streaming = false
	): Promise<{ uploadId: string }> {
		try {
			if (size > MAX_UPLOAD_BYTES) {
				throw new AgentError("too_large", "Uploads are limited to 20 GiB");
			}
			if (this.uploads.size >= MAX_CONCURRENT_UPLOADS) {
				throw new AgentError("busy", "Too many uploads in progress");
			}
			await this.files.assertDiskNotFull("upload files");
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
			const handle = await createOwnedFile(
				this.files.owner(),
				temp,
				streaming ? 0 : size
			);
			this.uploads.set(id, {
				chunks: new Map(),
				handle,
				id,
				lastActivity: Date.now(),
				size,
				streaming,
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
					upload.streaming
						? "Chunk extends past the upload size limit"
						: "Chunk extends past the declared upload size"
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

	/** Bytes of [0, limit) covered by written chunks (retries may overlap). */
	private received(upload: Upload, limit: number): number {
		const ranges = [...upload.chunks.entries()].sort((a, b) => a[0] - b[0]);
		let covered = 0;
		let end = 0;
		for (const [start, length] of ranges) {
			if (start >= limit) {
				break;
			}
			const stop = Math.min(start + length, limit);
			if (stop <= end) {
				continue;
			}
			covered += stop - Math.max(start, end);
			end = stop;
		}
		return covered;
	}

	/** The final size of an upload, validating `size` against its mode. */
	private finalSize(upload: Upload, size: number | undefined): number {
		if (!upload.streaming) {
			if (size !== undefined && size !== upload.size) {
				throw new AgentError(
					"invalid_params",
					`Upload size mismatch: declared ${upload.size} bytes, ended with ${size}`
				);
			}
			return upload.size;
		}
		if (size === undefined) {
			throw new AgentError(
				"invalid_params",
				"A streaming upload must be ended with its final size"
			);
		}
		if (size > upload.size) {
			throw new AgentError("too_large", "Upload exceeds its size limit");
		}
		return size;
	}

	/**
	 * Finish an upload: every byte of [0, size) must have been written. A
	 * streaming upload is truncated to `size` (required); a fixed-size one
	 * must match its declared size when `size` is given.
	 */
	async end(id: string, size?: number): Promise<{ ok: true }> {
		const upload = this.get(id);
		return await this.serialize(upload, async () => {
			const expected = this.finalSize(upload, size);
			const received = this.received(upload, expected);
			if (received !== expected) {
				throw new AgentError(
					"invalid_params",
					`Upload incomplete: received ${received} of ${expected} bytes`
				);
			}
			if (upload.streaming) {
				await upload.handle.truncate(expected);
			}
			await upload.handle.sync().catch(() => undefined);
			await upload.handle.close();
			this.uploads.delete(id);
			try {
				const st = await stat(upload.temp);
				if (st.size !== expected) {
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

	/** Sweep stale temp files now and every {@link UPLOAD_TEMP_SWEEP_INTERVAL_MS}. */
	startTempSweeper(intervalMs = UPLOAD_TEMP_SWEEP_INTERVAL_MS): void {
		if (this.tempSweeper) {
			return;
		}
		const run = () => {
			this.sweepStaleTemps().catch((error) =>
				log.warn("temp file sweep failed", error)
			);
		};
		this.tempSweeper = setInterval(run, intervalMs);
		this.tempSweeper.unref?.();
		run();
	}

	/**
	 * Remove `*.alchemy-upload-*` files older than `maxAgeMs` that belong to
	 * no active upload (left behind by agent crashes or reboots). Walks the
	 * data root without following symlinks (bounded depth and entry count,
	 * yielding to the event loop) and deletes as the data owner. Returns the
	 * number of files removed.
	 */
	sweepStaleTemps(
		now = Date.now(),
		maxAgeMs = UPLOAD_TEMP_MAX_AGE_MS
	): Promise<number> {
		this.sweeping ??= this.doSweep(now, maxAgeMs).finally(() => {
			this.sweeping = null;
		});
		return this.sweeping;
	}

	private async doSweep(now: number, maxAgeMs: number): Promise<number> {
		const root = (await this.files.resolve("")).abs;
		const active = new Set([...this.uploads.values()].map((u) => u.temp));
		const stale: string[] = [];
		for await (const path of walkTempFiles(root)) {
			if (active.has(path)) {
				continue;
			}
			try {
				const st = await lstat(path);
				if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
					stale.push(path);
				}
			} catch {
				// Vanished meanwhile.
			}
		}
		let removed = 0;
		for (let i = 0; i < stale.length; i += SWEEP_REMOVE_BATCH) {
			const batch = stale
				.slice(i, i + SWEEP_REMOVE_BATCH)
				// An upload may have started for that exact path meanwhile.
				.filter((path) => !this.isActiveTemp(path));
			try {
				await this.files.runOps(batch.map((path) => ({ op: "remove", path })));
				removed += batch.length;
			} catch (error) {
				log.warn("failed to remove stale upload temp files", error);
			}
		}
		if (removed > 0 || stale.length > 0) {
			log.info("removed stale upload temp files", { removed });
		}
		return removed;
	}

	private isActiveTemp(path: string): boolean {
		for (const upload of this.uploads.values()) {
			if (upload.temp === path) {
				return true;
			}
		}
		return false;
	}

	/**
	 * v6 M1 (`host.prepareShutdown`): stop the temp sweeper and abort every
	 * active upload so nothing keeps files open on the data volume. Resume
	 * with {@link startTempSweeper}.
	 */
	async suspend(): Promise<void> {
		if (this.tempSweeper) {
			clearInterval(this.tempSweeper);
			this.tempSweeper = null;
		}
		await this.sweeping?.catch(() => undefined);
		for (const id of [...this.uploads.keys()]) {
			await this.abort(id);
		}
	}

	async close(): Promise<void> {
		clearInterval(this.sweeper);
		await this.suspend();
	}
}
