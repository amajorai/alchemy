import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { AgentError } from "./errors";
import type { Owner } from "./owner";

/**
 * Mutating file operations on the game data directory run in a short-lived
 * helper process that drops to the game's file owner (uid/gid) before it
 * touches anything. The game process (and any plugin/mod code inside its
 * container) runs as that same uid and can swap a directory for a symlink
 * between our realpath() check and the syscall; with the uid drop such a race
 * can only reach what the container's uid can already reach. Without the drop
 * (agent not root, or no owner configured) the helper runs with the agent's
 * own credentials, so the code path is identical everywhere.
 */
export type FsOp =
	| { op: "mkdirp"; path: string }
	/** Create one directory (exclusive), with the given mode. */
	| { op: "mkdir"; path: string; mode: number }
	/** Write base64 `data` to a new `temp` file, set `mode`, rename over `path`. */
	| {
			op: "write";
			path: string;
			temp: string;
			data: string;
			mode: number | null;
	  }
	| { op: "rename"; from: string; to: string }
	| { op: "copy"; from: string; to: string }
	| { op: "remove"; path: string }
	| { op: "chmod"; path: string; mode: number }
	/** Create a new file (exclusive) of `size` bytes; returns its identity. */
	| { op: "create"; path: string; size: number }
	/** Remove escaping symlinks / special files and setuid bits; returns the skip count. */
	| { op: "sanitize"; dir: string; jail: string }
	/** Move every entry of `from` into `to`, merging directories. */
	| { op: "merge"; from: string; to: string };

export interface FileIdentity {
	dev: string;
	ino: string;
}

export type FsOpResult = null | number | FileIdentity;

/** Something that runs file operations as the data owner (the FileManager). */
export interface OwnerScope {
	owner: () => Owner | null;
	readonly root: string;
	runOps: (ops: FsOp[]) => Promise<FsOpResult[]>;
}

const HELPER_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * The helper's body. It is serialized with `Function.prototype.toString`, so it
 * must stay self-contained: no references to anything outside its parameters
 * and globals.
 */
function fsWorker(
	fs: typeof import("node:fs"),
	path: typeof import("node:path"),
	ops: FsOp[]
): FsOpResult[] {
	const within = (child: string, parent: string): boolean => {
		const rel = path.relative(parent, child);
		return !(
			rel === ".." ||
			rel.startsWith(`..${path.sep}`) ||
			path.isAbsolute(rel)
		);
	};
	/** Returns 1 when the entry was removed, otherwise the count below it. */
	const sanitizeEntry = (entry: string, jail: string): number => {
		const st = fs.lstatSync(entry);
		if (st.isSymbolicLink()) {
			const target = fs.readlinkSync(entry);
			const resolved = path.resolve(path.dirname(entry), target);
			if (path.isAbsolute(target) || !within(resolved, jail)) {
				fs.unlinkSync(entry);
				return 1;
			}
			return 0;
		}
		if (st.isDirectory()) {
			return sanitize(entry, jail);
		}
		if (st.isFile()) {
			// Strip setuid/setgid, keep permission and sticky bits.
			// biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
			if (st.mode & 0o6000) {
				// biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
				fs.chmodSync(entry, st.mode & 0o1777);
			}
			return 0;
		}
		fs.rmSync(entry, { force: true });
		return 1;
	};
	function sanitize(dir: string, jail: string): number {
		let skipped = 0;
		for (const name of fs.readdirSync(dir)) {
			skipped += sanitizeEntry(path.join(dir, name), jail);
		}
		return skipped;
	}
	const merge = (from: string, to: string): void => {
		for (const name of fs.readdirSync(from)) {
			const src = path.join(from, name);
			const dst = path.join(to, name);
			const srcStat = fs.lstatSync(src);
			let dstStat: ReturnType<typeof fs.lstatSync> | null = null;
			try {
				dstStat = fs.lstatSync(dst);
			} catch {
				dstStat = null;
			}
			if (dstStat === null || dstStat === undefined) {
				fs.renameSync(src, dst);
			} else if (srcStat.isDirectory() && dstStat.isDirectory()) {
				merge(src, dst);
			} else {
				fs.rmSync(dst, { force: true, recursive: true });
				fs.renameSync(src, dst);
			}
		}
	};
	const results: FsOpResult[] = [];
	for (const op of ops) {
		let result: FsOpResult = null;
		switch (op.op) {
			case "mkdirp":
				fs.mkdirSync(op.path, { recursive: true });
				break;
			case "mkdir":
				fs.mkdirSync(op.path, { mode: op.mode });
				break;
			case "write":
				try {
					fs.writeFileSync(op.temp, Buffer.from(op.data, "base64"), {
						flag: "wx",
					});
					if (op.mode !== null) {
						fs.chmodSync(op.temp, op.mode);
					}
					fs.renameSync(op.temp, op.path);
				} catch (error) {
					fs.rmSync(op.temp, { force: true });
					throw error;
				}
				break;
			case "rename":
				fs.renameSync(op.from, op.to);
				break;
			case "copy":
				fs.cpSync(op.from, op.to, {
					errorOnExist: true,
					force: false,
					preserveTimestamps: true,
					recursive: true,
					verbatimSymlinks: true,
				});
				break;
			case "remove":
				fs.rmSync(op.path, { force: true, recursive: true });
				break;
			case "chmod":
				fs.chmodSync(op.path, op.mode);
				break;
			case "create": {
				const fd = fs.openSync(op.path, "wx", 0o644);
				try {
					if (op.size > 0) {
						fs.ftruncateSync(fd, op.size);
					}
					const st = fs.fstatSync(fd, { bigint: true });
					result = { dev: String(st.dev), ino: String(st.ino) };
				} finally {
					fs.closeSync(fd);
				}
				break;
			}
			case "sanitize":
				result = sanitize(op.dir, op.jail);
				break;
			case "merge":
				merge(op.from, op.to);
				break;
			default:
				throw new Error("unknown fs op");
		}
		results.push(result);
	}
	return results;
}

const HELPER_SCRIPT = `const fs = require("node:fs");
const path = require("node:path");
const worker = ${fsWorker.toString()};
Bun.stdin.text().then((text) => {
	let out;
	try {
		const input = JSON.parse(text);
		if (input.uid !== null) {
			process.setgroups([]);
			process.setgid(input.gid);
			process.setuid(input.uid);
			if (process.getuid() !== input.uid || process.geteuid() !== input.uid) {
				throw new Error("failed to drop privileges");
			}
		}
		out = { results: worker(fs, path, input.ops) };
	} catch (error) {
		out = {
			error: {
				code: error && error.code ? String(error.code) : null,
				message: String((error && error.message) || error),
			},
		};
	}
	process.stdout.write(JSON.stringify(out));
});
`;

/** True when file operations must drop to `owner` (agent is root, owner is not). */
export function dropsTo(owner: Owner | null): owner is Owner {
	return (
		owner !== null &&
		owner.uid !== 0 &&
		typeof process.getuid === "function" &&
		process.getuid() === 0
	);
}

/** uid/gid options for spawning an external command as the file owner. */
export function spawnIdentity(owner: Owner | null): {
	gid?: number;
	uid?: number;
} {
	return dropsTo(owner) ? { gid: owner.gid, uid: owner.uid } : {};
}

class FsOpError extends Error {
	readonly code: string | undefined;

	constructor(message: string, code: string | null) {
		super(message);
		this.name = "FsOpError";
		this.code = code ?? undefined;
	}
}

/** Run `ops` in order in the helper (as `owner` when the agent is root). Stops at the first error. */
export async function runFsOps(
	owner: Owner | null,
	ops: FsOp[]
): Promise<FsOpResult[]> {
	if (ops.length === 0) {
		return [];
	}
	const identity = dropsTo(owner) ? owner : null;
	const input = JSON.stringify({
		gid: identity?.gid ?? null,
		ops,
		uid: identity?.uid ?? null,
	});
	const proc = Bun.spawn([process.execPath, "-e", HELPER_SCRIPT], {
		cwd: "/",
		env: { PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin" },
		stderr: "pipe",
		stdin: new TextEncoder().encode(input),
		stdout: "pipe",
	});
	const timer = setTimeout(() => proc.kill("SIGKILL"), HELPER_TIMEOUT_MS);
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		let parsed: {
			error?: { code: string | null; message: string };
			results?: FsOpResult[];
		};
		try {
			parsed = JSON.parse(stdout);
		} catch {
			throw new AgentError(
				"internal",
				`File helper failed (exit ${code}): ${stderr.trim().slice(-500)}`
			);
		}
		if (parsed.error) {
			throw new FsOpError(parsed.error.message, parsed.error.code);
		}
		return parsed.results ?? [];
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Create `path` as the owner (exclusive, `size` bytes) and open it for
 * writing from this process. The open refuses a symlink as the final
 * component and the opened inode must be the one the helper created, so a
 * concurrently swapped directory cannot redirect the write.
 */
export async function createOwnedFile(
	owner: Owner | null,
	path: string,
	size: number
): Promise<FileHandle> {
	const [created] = await runFsOps(owner, [{ op: "create", path, size }]);
	const identity = created as FileIdentity;
	const handle = await open(
		path,
		// Distinct flag bits, so the sum is the bitwise or.
		constants.O_WRONLY + constants.O_NOFOLLOW
	);
	try {
		const st = await handle.stat({ bigint: true });
		if (
			!st.isFile() ||
			String(st.dev) !== identity.dev ||
			String(st.ino) !== identity.ino
		) {
			throw new AgentError(
				"invalid_path",
				"File changed while it was being created"
			);
		}
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}
