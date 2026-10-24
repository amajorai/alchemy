import type { Subprocess } from "bun";
import { createLogger } from "../log";
import { dropsTo } from "../owned";
import type { Owner } from "../owner";
import { INTERNAL_MARKERS } from "../paths";

/**
 * Per-session SFTP file helper (v4 F9). One long-lived child per SSH
 * connection drops to the game's uid/gid before touching anything (the
 * same containment as the file manager's owned helper, see owned.ts) and
 * answers newline-delimited JSON requests. Paths are virtual SFTP paths
 * ("/" = the data root): `..` is clamped at the root, internal agent files
 * are invisible, and the deepest existing ancestor is realpath()ed so a
 * symlink can never lead outside the root. A symlink swapped in after the
 * check can only reach what the game uid can already reach.
 */

const log = createLogger("sftp");

/** Max bytes per READ answer. */
export const SFTP_READ_MAX_BYTES = 256 * 1024;
/** Open file/dir handles per session. */
export const SFTP_MAX_HANDLES = 256;
/** Entries per READDIR answer. */
export const SFTP_READDIR_BATCH = 128;

export interface HelperInit {
	gid: number | null;
	hide: string[];
	maxHandles: number;
	readdirBatch: number;
	root: string;
	uid: number | null;
	write: boolean;
}

export interface SftpAttrs {
	atime: number;
	gid: number;
	mode: number;
	mtime: number;
	size: number;
	uid: number;
}

export interface SftpDirEntry {
	attrs: SftpAttrs;
	filename: string;
}

/** Requests understood by the helper (`id` is added by the client). */
export type HelperRequest =
	| { op: "open"; path: string; flags: number; mode: number | null }
	| { op: "read"; handle: number; offset: number; length: number }
	| { op: "write"; handle: number; offset: number; data: string }
	| { op: "fstat"; handle: number }
	| { op: "fsetstat"; handle: number; mode: number | null }
	| { op: "close"; handle: number }
	| { op: "opendir"; path: string }
	| { op: "readdir"; handle: number }
	| { op: "stat"; path: string }
	| { op: "lstat"; path: string }
	| { op: "setstat"; path: string; mode: number | null }
	| { op: "remove"; path: string }
	| { op: "rmdir"; path: string }
	| { op: "mkdir"; path: string; mode: number | null }
	| { op: "rename"; from: string; to: string };

/** Results: a handle, attrs, data (base64; null = EOF), entries (null = EOF) or null. */
export type HelperResult =
	| number
	| SftpAttrs
	| { data: string | null }
	| { entries: SftpDirEntry[] | null }
	| null;

/**
 * The helper's body. Serialized with `Function.prototype.toString`, so it
 * must stay self-contained (globals and parameters only). Returns the
 * request handler.
 */
function sftpWorker(
	fs: typeof import("node:fs"),
	path: typeof import("node:path"),
	init: HelperInit
): (request: HelperRequest) => HelperResult {
	const fail = (code: string, message: string): never => {
		throw Object.assign(new Error(message), { code });
	};
	const realRoot = fs.realpathSync(init.root);
	const handles = new Map<
		number,
		| { kind: "file"; fd: number }
		| { kind: "dir"; abs: string; names: string[]; pos: number }
	>();
	let nextHandle = 1;
	// Distinct flag bits: the sums below are bitwise ors.
	const c = fs.constants;
	const within = (child: string): boolean => {
		const rel = path.relative(realRoot, child);
		return !(
			rel === ".." ||
			rel.startsWith(`..${path.sep}`) ||
			path.isAbsolute(rel)
		);
	};
	const segmentsOf = (virtual: string): string[] => {
		if (typeof virtual !== "string" || virtual.includes("\0")) {
			fail("EINVAL", "Invalid path");
		}
		const out: string[] = [];
		for (const segment of virtual.split("/")) {
			if (segment === "" || segment === ".") {
				continue;
			}
			if (segment === "..") {
				out.pop();
				continue;
			}
			if (init.hide.some((marker) => segment.includes(marker))) {
				fail("ENOENT", "No such file");
			}
			out.push(segment);
		}
		return out;
	};
	const lexists = (file: string): boolean => {
		try {
			fs.lstatSync(file);
			return true;
		} catch {
			return false;
		}
	};
	/** Absolute host path of a virtual path; never outside the root. */
	const resolve = (virtual: string, followFinal: boolean): string => {
		const segments = segmentsOf(virtual);
		const follow = followFinal ? segments.length : segments.length - 1;
		let existing = Math.max(0, follow);
		while (
			existing > 0 &&
			!lexists(path.join(realRoot, ...segments.slice(0, existing)))
		) {
			existing -= 1;
		}
		let base = realRoot;
		if (existing > 0) {
			try {
				base = fs.realpathSync(
					path.join(realRoot, ...segments.slice(0, existing))
				);
			} catch {
				fail("EACCES", "Path traverses a broken symbolic link");
			}
		}
		const abs = path.join(base, ...segments.slice(existing));
		if (!(within(base) && within(abs))) {
			fail("EACCES", "Path leads outside the server files");
		}
		return abs;
	};
	const requireWrite = (): void => {
		if (!init.write) {
			fail("EACCES", "This session is read-only");
		}
	};
	const attrsOf = (st: import("node:fs").Stats): SftpAttrs => ({
		atime: Math.floor(st.atimeMs / 1000),
		gid: st.gid,
		mode: st.mode,
		mtime: Math.floor(st.mtimeMs / 1000),
		size: st.size,
		uid: st.uid,
	});
	const safeMode = (mode: number | null, fallback: number): number =>
		// biome-ignore lint/suspicious/noBitwiseOperators: permission bits (no setuid/setgid)
		mode === null ? fallback : mode & 0o1777;
	const addHandle = (entry: Parameters<typeof handles.set>[1]): number => {
		if (handles.size >= init.maxHandles) {
			fail("EMFILE", "Too many open files");
		}
		const id = nextHandle;
		nextHandle += 1;
		handles.set(id, entry);
		return id;
	};
	const fileHandle = (id: number): number => {
		const entry = handles.get(id);
		return entry?.kind === "file" ? entry.fd : fail("EBADF", "Invalid handle");
	};
	const openFlags = (flags: number): number => {
		// SFTP v3 pflags: READ 1, WRITE 2, APPEND 4, CREAT 8, TRUNC 16, EXCL 32.
		const read = flags % 2 === 1;
		const write = Math.floor(flags / 2) % 2 === 1;
		const append = Math.floor(flags / 4) % 2 === 1;
		const creat = Math.floor(flags / 8) % 2 === 1;
		const trunc = Math.floor(flags / 16) % 2 === 1;
		const excl = Math.floor(flags / 32) % 2 === 1;
		let access = c.O_RDONLY;
		if (write || append) {
			access = read ? c.O_RDWR : c.O_WRONLY;
		}
		return (
			access +
			(append ? c.O_APPEND : 0) +
			(creat ? c.O_CREAT : 0) +
			(trunc ? c.O_TRUNC : 0) +
			(excl ? c.O_EXCL : 0) +
			c.O_NOFOLLOW +
			c.O_NONBLOCK
		);
	};
	const open = (req: Extract<HelperRequest, { op: "open" }>): number => {
		// Any of WRITE/APPEND/CREAT/TRUNC/EXCL modifies the file system.
		if (req.flags >= 2) {
			requireWrite();
		}
		const abs = resolve(req.path, true);
		const fd = fs.openSync(
			abs,
			openFlags(req.flags),
			safeMode(req.mode, 0o644)
		);
		if (!fs.fstatSync(fd).isFile()) {
			fs.closeSync(fd);
			fail("EISDIR", "Not a regular file");
		}
		return addHandle({ fd, kind: "file" });
	};
	const read = (req: Extract<HelperRequest, { op: "read" }>) => {
		const fd = fileHandle(req.handle);
		const buffer = Buffer.alloc(Math.max(0, req.length));
		const bytes = fs.readSync(fd, buffer, 0, buffer.length, req.offset);
		return {
			data: bytes === 0 ? null : buffer.subarray(0, bytes).toString("base64"),
		};
	};
	const write = (req: Extract<HelperRequest, { op: "write" }>): null => {
		requireWrite();
		const fd = fileHandle(req.handle);
		const data = Buffer.from(req.data, "base64");
		let done = 0;
		while (done < data.length) {
			done += fs.writeSync(
				fd,
				data,
				done,
				data.length - done,
				req.offset + done
			);
		}
		return null;
	};
	const close = (id: number): null => {
		const entry = handles.get(id);
		if (!entry) {
			fail("EBADF", "Invalid handle");
		}
		handles.delete(id);
		if (entry?.kind === "file") {
			fs.closeSync(entry.fd);
		}
		return null;
	};
	const opendir = (virtual: string): number => {
		const abs = resolve(virtual, true);
		if (!fs.statSync(abs).isDirectory()) {
			fail("ENOTDIR", "Not a directory");
		}
		const names = fs
			.readdirSync(abs)
			.filter((name) => !init.hide.some((marker) => name.includes(marker)))
			.sort();
		return addHandle({ abs, kind: "dir", names, pos: 0 });
	};
	const readdir = (id: number) => {
		const entry = handles.get(id);
		if (entry?.kind !== "dir") {
			return fail("EBADF", "Invalid handle");
		}
		if (entry.pos >= entry.names.length) {
			return { entries: null };
		}
		const batch = entry.names.slice(entry.pos, entry.pos + init.readdirBatch);
		entry.pos += batch.length;
		const entries: SftpDirEntry[] = [];
		for (const filename of batch) {
			try {
				entries.push({
					attrs: attrsOf(fs.lstatSync(path.join(entry.abs, filename))),
					filename,
				});
			} catch {
				// Vanished between readdir and lstat.
			}
		}
		return { entries };
	};
	const notRoot = (abs: string): string =>
		abs === realRoot ? fail("EACCES", "The root cannot be changed") : abs;
	const remove = (virtual: string): null => {
		requireWrite();
		const abs = notRoot(resolve(virtual, false));
		if (fs.lstatSync(abs).isDirectory()) {
			fail("EISDIR", "Is a directory");
		}
		fs.unlinkSync(abs);
		return null;
	};
	const rename = (from: string, to: string): null => {
		requireWrite();
		const source = notRoot(resolve(from, false));
		const target = notRoot(resolve(to, false));
		fs.lstatSync(source);
		if (lexists(target)) {
			fail("EEXIST", "Target exists");
		}
		fs.renameSync(source, target);
		return null;
	};
	const handlers: {
		[K in HelperRequest["op"]]: (
			req: Extract<HelperRequest, { op: K }>
		) => HelperResult;
	} = {
		close: (req) => close(req.handle),
		fsetstat: (req) => {
			requireWrite();
			if (req.mode !== null) {
				fs.fchmodSync(fileHandle(req.handle), safeMode(req.mode, 0o644));
			}
			return null;
		},
		fstat: (req) => attrsOf(fs.fstatSync(fileHandle(req.handle))),
		lstat: (req) => attrsOf(fs.lstatSync(resolve(req.path, false))),
		mkdir: (req) => {
			requireWrite();
			fs.mkdirSync(notRoot(resolve(req.path, false)), {
				mode: safeMode(req.mode, 0o755),
			});
			return null;
		},
		open,
		opendir: (req) => opendir(req.path),
		read,
		readdir: (req) => readdir(req.handle),
		remove: (req) => remove(req.path),
		rename: (req) => rename(req.from, req.to),
		rmdir: (req) => {
			requireWrite();
			fs.rmdirSync(notRoot(resolve(req.path, false)));
			return null;
		},
		setstat: (req) => {
			requireWrite();
			if (req.mode !== null) {
				fs.chmodSync(
					notRoot(resolve(req.path, true)),
					safeMode(req.mode, 0o644)
				);
			}
			return null;
		},
		stat: (req) => attrsOf(fs.statSync(resolve(req.path, true))),
		write,
	};
	return (request) => {
		const handler = handlers[request.op] as
			| ((req: HelperRequest) => HelperResult)
			| undefined;
		return handler ? handler(request) : fail("ENOSYS", "Unknown operation");
	};
}

const HELPER_SCRIPT = `const fs = require("node:fs");
const path = require("node:path");
const sftpWorker = ${sftpWorker.toString()};
const reply = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
(async () => {
	const decoder = new TextDecoder();
	let buffer = "";
	let handle = null;
	const onLine = (line) => {
		if (handle === null) {
			const init = JSON.parse(line);
			if (init.uid !== null) {
				process.setgroups([]);
				process.setgid(init.gid);
				process.setuid(init.uid);
				if (process.getuid() !== init.uid || process.geteuid() !== init.uid) {
					throw new Error("failed to drop privileges");
				}
			}
			process.umask(0o022);
			handle = sftpWorker(fs, path, init);
			reply({ ready: true });
			return;
		}
		const request = JSON.parse(line);
		try {
			reply({ id: request.id, ok: true, result: handle(request) });
		} catch (error) {
			reply({
				code: error && error.code ? String(error.code) : "EIO",
				id: request.id,
				message: String((error && error.message) || error),
				ok: false,
			});
		}
	};
	for await (const chunk of Bun.stdin.stream()) {
		buffer += decoder.decode(chunk, { stream: true });
		let index = buffer.indexOf("\\n");
		while (index !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line.length > 0) {
				onLine(line);
			}
			index = buffer.indexOf("\\n");
		}
	}
	process.exit(0);
})().catch((error) => {
	process.stderr.write(String((error && error.stack) || error));
	process.exit(1);
});
`;

/** An errno-style failure from the helper (`code` = ENOENT, EACCES, ...). */
export class HelperError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "HelperError";
		this.code = code;
	}
}

interface Pending {
	reject: (error: Error) => void;
	resolve: (result: HelperResult) => void;
}

/** Parent side of one helper process. */
export class SftpFsHelper {
	private readonly proc: Subprocess<"pipe", "pipe", "pipe">;
	private readonly pending = new Map<number, Pending>();
	private seq = 0;
	private closed = false;
	private readonly ready: Promise<void>;

	private constructor(init: HelperInit) {
		this.proc = Bun.spawn([process.execPath, "-e", HELPER_SCRIPT], {
			cwd: "/",
			env: { PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin" },
			stderr: "pipe",
			stdin: "pipe",
			stdout: "pipe",
		});
		let markReady: () => void = () => undefined;
		let markFailed: (error: Error) => void = () => undefined;
		this.ready = new Promise<void>((resolve, reject) => {
			markReady = resolve;
			markFailed = reject;
		});
		this.ready.catch(() => undefined);
		this.readReplies(markReady).catch(() => undefined);
		this.proc.exited.then(
			(code) => this.onExit(code, markFailed),
			() => this.onExit(null, markFailed)
		);
		this.proc.stdin.write(`${JSON.stringify(init)}\n`);
		this.proc.stdin.flush();
	}

	/** Spawn a helper for the data root, as `owner` when the agent is root. */
	static async start(options: {
		owner: Owner | null;
		root: string;
		write: boolean;
	}): Promise<SftpFsHelper> {
		const identity = dropsTo(options.owner) ? options.owner : null;
		const helper = new SftpFsHelper({
			gid: identity?.gid ?? null,
			hide: [...INTERNAL_MARKERS],
			maxHandles: SFTP_MAX_HANDLES,
			readdirBatch: SFTP_READDIR_BATCH,
			root: options.root,
			uid: identity?.uid ?? null,
			write: options.write,
		});
		await helper.ready;
		return helper;
	}

	private async onExit(
		code: number | null,
		markFailed: (error: Error) => void
	): Promise<void> {
		const stderr = await new Response(this.proc.stderr).text().catch(() => "");
		if (!this.closed) {
			log.warn("sftp helper exited", { code, stderr: stderr.slice(-300) });
		}
		this.closed = true;
		this.fail(new HelperError("EIO", "The file helper stopped"));
		markFailed(new HelperError("EIO", "The file helper did not start"));
	}

	private async readReplies(markReady: () => void): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of this.proc.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let index = buffer.indexOf("\n");
			while (index !== -1) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				this.onReply(line, markReady);
				index = buffer.indexOf("\n");
			}
		}
	}

	private onReply(line: string, markReady: () => void): void {
		let message: {
			code?: string;
			id?: number;
			message?: string;
			ok?: boolean;
			ready?: boolean;
			result?: HelperResult;
		};
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message.ready) {
			markReady();
			return;
		}
		const entry =
			message.id === undefined ? undefined : this.pending.get(message.id);
		if (!(entry && message.id !== undefined)) {
			return;
		}
		this.pending.delete(message.id);
		if (message.ok) {
			entry.resolve(message.result ?? null);
		} else {
			entry.reject(
				new HelperError(message.code ?? "EIO", message.message ?? "I/O error")
			);
		}
	}

	private fail(error: Error): void {
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			entry.reject(error);
		}
	}

	call<T extends HelperResult>(request: HelperRequest): Promise<T> {
		if (this.closed) {
			return Promise.reject(new HelperError("EIO", "Session closed"));
		}
		this.seq += 1;
		const id = this.seq;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, {
				reject,
				resolve: resolve as (result: HelperResult) => void,
			});
			try {
				this.proc.stdin.write(`${JSON.stringify({ ...request, id })}\n`);
				this.proc.stdin.flush();
			} catch (error) {
				this.pending.delete(id);
				reject(
					new HelperError(
						"EIO",
						error instanceof Error ? error.message : "write failed"
					)
				);
			}
		});
	}

	/** Stop the helper (closes every handle it holds). */
	close(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.fail(new HelperError("EIO", "Session closed"));
		try {
			this.proc.stdin.end();
		} catch {
			// already gone
		}
		this.proc.kill("SIGKILL");
	}
}
