import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { FileEntry } from "@alchemy/shared/protocol";
import { RpcErrorCodeSchema } from "@alchemy/shared/protocol";
import { AgentError } from "./errors";
import type { Owner } from "./owner";

/**
 * File operations on the game data directory (mutations and, since v3 H3,
 * reads) run in a short-lived helper process that drops to the game's file
 * owner (uid/gid) before it touches anything. The game process (and any plugin/mod code inside its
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
	| { op: "merge"; from: string; to: string }
	/** Read a whole regular file as UTF-8 (refused above `maxBytes`). */
	| { op: "readText"; path: string; maxBytes: number }
	/** Read up to `length` bytes of a regular file at `offset` (base64). */
	| { op: "readChunk"; path: string; offset: number; length: number }
	/** Describe one entry (lstat: a symlink is reported as such). */
	| { op: "stat"; path: string; rel: string; text: TextSniff }
	/** Describe the entries of a directory, skipping names containing `hide`. */
	| {
			op: "list";
			path: string;
			rel: string;
			hide: string[];
			max: number;
			text: TextSniff;
	  }
	/**
	 * v4 F8: describe the world candidates in `dir` (real subdirectories,
	 * never symlinks) and read `properties` (server.properties) if present.
	 */
	| {
			op: "worldScan";
			dir: string;
			properties: string;
			maxLevelBytes: number;
			max: number;
	  }
	/**
	 * v4 F8: directories below `dir` (relative, "" = `dir`) holding a regular
	 * `level.dat`, breadth first, shallowest depth only, without following
	 * symlinks.
	 */
	| { op: "findLevelRoots"; dir: string; maxDepth: number }
	/**
	 * v7 P1: the newest regular file named like `pattern` in one of `dirs`
	 * (relative to `root`, `.` = the root; a symlinked dir is skipped)
	 * modified at or after `notBefore`; up to `maxBytes` from its head.
	 */
	| {
			op: "crashReport";
			root: string;
			dirs: string[];
			/** RegExp source and flags (without `g`/`y`). */
			pattern: string;
			flags: string;
			notBefore: number;
			maxBytes: number;
	  }
	/**
	 * v7 P7: walk `dir` breadth first without following symlinks and list
	 * its regular files (sorted per directory). Directories named in
	 * `skipDirs` are not entered, names containing `hide` are ignored. Stops
	 * after `maxEntries` entries or at `deadline` (epoch ms).
	 */
	| {
			op: "searchWalk";
			dir: string;
			rel: string;
			skipDirs: string[];
			hide: string[];
			maxEntries: number;
			deadline: number;
	  }
	/**
	 * v7 P7: literal line search in `files` (regular files only, never
	 * through a symlink, and only when the opened file really lies inside
	 * `root`), skipping files over `maxFileBytes` and files with a NUL in
	 * the first `sniffBytes`. Stops at `maxMatches` or `deadline`.
	 */
	| {
			op: "searchGrep";
			root: string;
			files: string[];
			needle: string;
			caseSensitive: boolean;
			maxFileBytes: number;
			sniffBytes: number;
			maxMatchesPerFile: number;
			maxMatches: number;
			deadline: number;
			windowChars: number;
	  };

/** How {@link FileEntry.editable} is decided: size cap and NUL sniff length. */
export interface TextSniff {
	maxBytes: number;
	sniffBytes: number;
}

export interface FileIdentity {
	dev: string;
	ino: string;
}

export interface OwnedText {
	content: string;
	size: number;
}

export interface OwnedChunk {
	bytesRead: number;
	/** base64 */
	data: string;
	size: number;
}

/** One directory seen by `worldScan`. */
export interface WorldDirScan {
	/** `DIM1` (the End) inside the directory. */
	hasDimEnd: boolean;
	/** `DIM-1` (the Nether) inside the directory. */
	hasDimNether: boolean;
	/** `level.dat`: mtime and (when small enough) its bytes, base64. */
	levelDat: { data: string | null; mtimeMs: number } | null;
	name: string;
}

export interface WorldScan {
	dirs: WorldDirScan[];
	/** server.properties text; null when missing or not a regular file. */
	properties: string | null;
}

/** Result of the `crashReport` op (path relative to the root). */
export interface OwnedCrashReport {
	excerpt: string;
	path: string;
	truncated: boolean;
}

/** One regular file seen by `searchWalk`. */
export interface SearchWalkFile {
	name: string;
	/** Relative to the data root ("" never: always a file below it). */
	rel: string;
	/** Entries visited up to and including this one. */
	seen: number;
	size: number;
}

export interface SearchWalk {
	files: SearchWalkFile[];
	scanned: number;
	/** Stopped at the entry limit or the deadline. */
	truncated: boolean;
}

/** One matching line found by `searchGrep`. */
export interface SearchGrepHit {
	/** Index into the op's `files`. */
	file: number;
	/** 1-based line number. */
	line: number;
	/** The line, or a window of `windowChars` around the hit of a longer line. */
	text: string;
}

export interface SearchGrep {
	hits: SearchGrepHit[];
	/** Stopped before every file was searched (deadline or `maxMatches`). */
	truncated: boolean;
}

export type FsOpResult =
	| null
	| OwnedCrashReport
	| SearchWalk
	| SearchGrep
	| number
	| string[]
	| FileIdentity
	| OwnedText
	| OwnedChunk
	| FileEntry
	| FileEntry[]
	| WorldScan;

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
	/** An error the parent turns into `AgentError(code, message)`. */
	const agentFail = (code: string, message: string): never => {
		throw Object.assign(new Error(message), { code: `agent:${code}` });
	};
	// Distinct flag bits, so the sum is the bitwise or. O_NONBLOCK keeps a
	// FIFO swapped in for a file from blocking the open.
	const readFlags = fs.constants.O_RDONLY + fs.constants.O_NONBLOCK;
	const openRegular = (file: string): { fd: number; size: number } => {
		const fd = fs.openSync(file, readFlags);
		const st = fs.fstatSync(fd);
		if (!st.isFile()) {
			fs.closeSync(fd);
			agentFail("invalid_path", "Path is not a regular file");
		}
		return { fd, size: st.size };
	};
	const readFully = (fd: number, length: number, position: number) => {
		const buffer = Buffer.alloc(length);
		let done = 0;
		while (done < length) {
			const n = fs.readSync(fd, buffer, done, length - done, position + done);
			if (n === 0) {
				break;
			}
			done += n;
		}
		return buffer.subarray(0, done);
	};
	const looksTextual = (file: string, sniffBytes: number): boolean => {
		let fd: number | null = null;
		try {
			fd = fs.openSync(file, readFlags + fs.constants.O_NOFOLLOW);
			return !readFully(fd, sniffBytes, 0).includes(0);
		} catch {
			return false;
		} finally {
			if (fd !== null) {
				fs.closeSync(fd);
			}
		}
	};
	const describe = (abs: string, rel: string, text: TextSniff): FileEntry => {
		const st = fs.lstatSync(abs);
		let type: FileEntry["type"] = "file";
		if (st.isSymbolicLink()) {
			type = "symlink";
		} else if (st.isDirectory()) {
			type = "directory";
		}
		const editable =
			type === "file" &&
			st.isFile() &&
			st.size <= text.maxBytes &&
			looksTextual(abs, text.sniffBytes);
		return {
			editable,
			// biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
			mode: (st.mode & 0o777).toString(8).padStart(3, "0"),
			modifiedAt: Math.round(st.mtimeMs),
			name: rel === "" ? "" : path.basename(rel),
			path: rel,
			size: type === "directory" ? 0 : st.size,
			type,
		};
	};
	const list = (op: Extract<FsOp, { op: "list" }>): FileEntry[] => {
		if (!fs.statSync(op.path).isDirectory()) {
			agentFail("invalid_path", "Path is not a directory");
		}
		const names = fs
			.readdirSync(op.path)
			.filter((name) => !op.hide.some((marker) => name.includes(marker)))
			.slice(0, op.max);
		const entries: FileEntry[] = [];
		for (const name of names) {
			try {
				entries.push(
					describe(
						path.join(op.path, name),
						op.rel === "" ? name : `${op.rel}/${name}`,
						op.text
					)
				);
			} catch {
				// Vanished between readdir and lstat.
			}
		}
		return entries;
	};
	const readText = (op: Extract<FsOp, { op: "readText" }>): OwnedText => {
		const file = openRegular(op.path);
		try {
			if (file.size > op.maxBytes) {
				agentFail(
					"too_large",
					`File is larger than ${Math.floor(op.maxBytes / 1024 / 1024)} MiB; download it instead`
				);
			}
			// Read one byte past the cap: a file growing after fstat is refused.
			const bytes = readFully(file.fd, op.maxBytes + 1, 0);
			if (bytes.length > op.maxBytes) {
				agentFail("too_large", "File grew past the text size limit");
			}
			return { content: bytes.toString("utf8"), size: bytes.length };
		} finally {
			fs.closeSync(file.fd);
		}
	};
	const readChunk = (op: Extract<FsOp, { op: "readChunk" }>): OwnedChunk => {
		const file = openRegular(op.path);
		try {
			const want = Math.max(0, Math.min(op.length, file.size - op.offset));
			const bytes = readFully(file.fd, want, op.offset);
			return {
				bytesRead: bytes.length,
				data: bytes.toString("base64"),
				size: file.size,
			};
		} finally {
			fs.closeSync(file.fd);
		}
	};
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
	const lstatOrNull = (file: string) => {
		try {
			return fs.lstatSync(file);
		} catch {
			return null;
		}
	};
	const readSmall = (file: string, maxBytes: number): Buffer | null => {
		let fd: number | null = null;
		try {
			fd = fs.openSync(file, readFlags + fs.constants.O_NOFOLLOW);
			const st = fs.fstatSync(fd);
			return st.isFile() && st.size <= maxBytes
				? readFully(fd, st.size, 0)
				: null;
		} catch {
			return null;
		} finally {
			if (fd !== null) {
				fs.closeSync(fd);
			}
		}
	};
	const readdirOrEmpty = (dir: string): string[] => {
		try {
			return fs.readdirSync(dir);
		} catch {
			return [];
		}
	};
	const isDir = (file: string): boolean =>
		lstatOrNull(file)?.isDirectory() ?? false;
	const scanWorldDir = (
		abs: string,
		name: string,
		maxLevelBytes: number
	): WorldDirScan => {
		const levelPath = path.join(abs, "level.dat");
		const level = lstatOrNull(levelPath);
		let levelDat: WorldDirScan["levelDat"] = null;
		if (level?.isFile()) {
			const data = readSmall(levelPath, maxLevelBytes);
			levelDat = {
				data: data ? data.toString("base64") : null,
				mtimeMs: Math.round(level.mtimeMs),
			};
		}
		return {
			hasDimEnd: isDir(path.join(abs, "DIM1")),
			hasDimNether: isDir(path.join(abs, "DIM-1")),
			levelDat,
			name,
		};
	};
	const worldScan = (op: Extract<FsOp, { op: "worldScan" }>): WorldScan => {
		const props = readSmall(op.properties, 1024 * 1024);
		const dirs: WorldDirScan[] = [];
		for (const name of readdirOrEmpty(op.dir).sort().slice(0, op.max)) {
			const abs = path.join(op.dir, name);
			if (isDir(abs)) {
				dirs.push(scanWorldDir(abs, name, op.maxLevelBytes));
			}
		}
		return { dirs, properties: props ? props.toString("utf8") : null };
	};
	const maxScannedEntries = 20_000;
	const hasLevelDat = (dir: string): boolean =>
		lstatOrNull(path.join(dir, "level.dat"))?.isFile() ?? false;
	/** Subdirectories (relative to `root`) of every dir in `rels`. */
	const childDirs = (
		root: string,
		rels: string[],
		budget: { left: number }
	): string[] => {
		const next: string[] = [];
		for (const rel of rels) {
			const names = readdirOrEmpty(path.join(root, rel));
			budget.left -= names.length;
			if (budget.left < 0) {
				agentFail("invalid_params", "The archive has too many entries");
			}
			const dirs = names
				.map((name) => (rel === "" ? name : `${rel}/${name}`))
				.filter((child) => isDir(path.join(root, child)));
			next.push(...dirs);
		}
		return next;
	};
	const findLevelRoots = (
		op: Extract<FsOp, { op: "findLevelRoots" }>
	): string[] => {
		let frontier: string[] = [""];
		const budget = { left: maxScannedEntries };
		for (let depth = 0; depth <= op.maxDepth; depth += 1) {
			const found = frontier.filter((rel) =>
				hasLevelDat(path.join(op.dir, rel))
			);
			if (found.length > 0) {
				return found.sort();
			}
			frontier = childDirs(op.dir, frontier, budget);
		}
		return [];
	};
	/** The fd's real path stays inside `root` (Linux /proc; skipped elsewhere). */
	const fdWithin = (fd: number, root: string): boolean => {
		let target: string;
		try {
			target = fs.readlinkSync(`/proc/self/fd/${fd}`);
		} catch {
			return true;
		}
		return within(target, root);
	};
	interface CrashCandidate {
		mtimeMs: number;
		rel: string;
	}
	/** Fresh regular files named like `pattern` in one real (not symlinked) dir. */
	const crashCandidates = (
		op: Extract<FsOp, { op: "crashReport" }>,
		dirRel: string,
		pattern: RegExp
	): CrashCandidate[] => {
		const abs = dirRel === "." ? op.root : path.join(op.root, dirRel);
		if (!(lstatOrNull(abs)?.isDirectory() && within(abs, op.root))) {
			return [];
		}
		const found: CrashCandidate[] = [];
		for (const name of readdirOrEmpty(abs).filter((n) => pattern.test(n))) {
			const st = lstatOrNull(path.join(abs, name));
			if (st?.isFile() && st.mtimeMs >= op.notBefore) {
				found.push({
					mtimeMs: st.mtimeMs,
					rel: dirRel === "." ? name : `${dirRel}/${name}`,
				});
			}
		}
		return found;
	};
	const readCrashFile = (
		op: Extract<FsOp, { op: "crashReport" }>,
		rel: string
	): OwnedCrashReport | null => {
		let fd: number | null = null;
		try {
			fd = fs.openSync(
				path.join(op.root, rel),
				readFlags + fs.constants.O_NOFOLLOW
			);
			if (!(fs.fstatSync(fd).isFile() && fdWithin(fd, op.root))) {
				return null;
			}
			const bytes = readFully(fd, op.maxBytes + 1, 0);
			// `stream` drops a multi-byte character cut at the cap.
			const excerpt = new TextDecoder().decode(bytes.subarray(0, op.maxBytes), {
				stream: true,
			});
			return { excerpt, path: rel, truncated: bytes.length > op.maxBytes };
		} catch {
			return null;
		} finally {
			if (fd !== null) {
				fs.closeSync(fd);
			}
		}
	};
	const crashReport = (
		op: Extract<FsOp, { op: "crashReport" }>
	): OwnedCrashReport | null => {
		const pattern = new RegExp(op.pattern, op.flags);
		const [newest] = op.dirs
			.flatMap((dirRel) => crashCandidates(op, dirRel, pattern))
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
		return newest ? readCrashFile(op, newest.rel) : null;
	};
	interface WalkDir {
		abs: string;
		rel: string;
	}
	interface WalkState {
		files: SearchWalkFile[];
		next: WalkDir[];
		scanned: number;
	}
	/**
	 * Sorted entries of a directory; empty when unreadable for the game uid,
	 * or when the path no longer resolves inside `root` (an intermediate
	 * directory swapped for a symlink mid-walk). The listing is read through
	 * the checked fd so a later swap cannot redirect it.
	 */
	const direntsOrEmpty = (
		dir: string,
		root: string
	): import("node:fs").Dirent[] => {
		let fd: number | null = null;
		try {
			fd = fs.openSync(
				dir,
				readFlags + fs.constants.O_DIRECTORY + fs.constants.O_NOFOLLOW
			);
			if (!fdWithin(fd, root)) {
				return [];
			}
			const viaFd = `/proc/self/fd/${fd}`;
			return fs
				.readdirSync(fs.existsSync(viaFd) ? viaFd : dir, {
					withFileTypes: true,
				})
				.sort((a, b) => (a.name < b.name ? -1 : 1));
		} catch {
			return [];
		} finally {
			if (fd !== null) {
				fs.closeSync(fd);
			}
		}
	};
	/** Record one entry. Dirent types are lstat types: symlinks are never entered. */
	const walkEntry = (
		op: Extract<FsOp, { op: "searchWalk" }>,
		dir: WalkDir,
		entry: import("node:fs").Dirent,
		state: WalkState
	): void => {
		const { name } = entry;
		if (op.hide.some((marker) => name.includes(marker))) {
			return;
		}
		const abs = path.join(dir.abs, name);
		const rel = dir.rel === "" ? name : `${dir.rel}/${name}`;
		if (entry.isDirectory()) {
			if (!op.skipDirs.includes(name)) {
				state.next.push({ abs, rel });
			}
			return;
		}
		const st = entry.isFile() ? lstatOrNull(abs) : null;
		if (st?.isFile()) {
			state.files.push({ name, rel, seen: state.scanned, size: st.size });
		}
	};
	const searchWalk = (op: Extract<FsOp, { op: "searchWalk" }>): SearchWalk => {
		if (!fs.statSync(op.dir).isDirectory()) {
			agentFail("invalid_path", "Path is not a directory");
		}
		const state: WalkState = { files: [], next: [], scanned: 0 };
		let queue: WalkDir[] = [{ abs: op.dir, rel: op.rel }];
		while (queue.length > 0) {
			state.next = [];
			for (const dir of queue) {
				for (const entry of direntsOrEmpty(dir.abs, op.dir)) {
					if (state.scanned >= op.maxEntries || Date.now() >= op.deadline) {
						return {
							files: state.files,
							scanned: state.scanned,
							truncated: true,
						};
					}
					state.scanned += 1;
					walkEntry(op, dir, entry, state);
				}
			}
			queue = state.next;
		}
		return { files: state.files, scanned: state.scanned, truncated: false };
	};
	const grepChunkBytes = 64 * 1024;
	/** The line, or `windowChars` around the hit `at` of a longer line. */
	const hitWindow = (line: string, at: number, windowChars: number) => {
		if (line.length <= windowChars) {
			return line;
		}
		const start = Math.max(
			0,
			Math.min(at - Math.floor(windowChars / 2), line.length - windowChars)
		);
		return line.slice(start, start + windowChars);
	};
	interface GrepFileState {
		hits: { line: number; text: string }[];
		limit: number;
		lineNo: number;
		needle: string;
	}
	const grepLine = (
		op: Extract<FsOp, { op: "searchGrep" }>,
		state: GrepFileState,
		raw: string
	): void => {
		state.lineNo += 1;
		const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		const at = (op.caseSensitive ? text : text.toLowerCase()).indexOf(
			state.needle
		);
		if (at >= 0 && state.hits.length < state.limit) {
			state.hits.push({
				line: state.lineNo,
				text: hitWindow(text, at, op.windowChars),
			});
		}
	};
	/** Stream an open regular file line by line; null when it looks binary. */
	const grepOpenFile = (
		fd: number,
		op: Extract<FsOp, { op: "searchGrep" }>,
		state: GrepFileState
	): GrepFileState["hits"] | null => {
		const decoder = new TextDecoder();
		let pending = "";
		let offset = 0;
		while (offset < op.maxFileBytes && state.hits.length < state.limit) {
			const chunk = readFully(
				fd,
				Math.min(grepChunkBytes, op.maxFileBytes - offset),
				offset
			);
			if (chunk.length === 0) {
				break;
			}
			if (offset === 0 && chunk.subarray(0, op.sniffBytes).includes(0)) {
				return null;
			}
			offset += chunk.length;
			const lines = (pending + decoder.decode(chunk, { stream: true })).split(
				"\n"
			);
			pending = lines.pop() ?? "";
			for (const line of lines) {
				grepLine(op, state, line);
			}
			if (Date.now() >= op.deadline) {
				return state.hits;
			}
		}
		pending += decoder.decode();
		if (pending !== "") {
			grepLine(op, state, pending);
		}
		return state.hits;
	};
	/** Matching lines of one file; null when skipped (binary, too large, not a file). */
	const grepFile = (
		file: string,
		op: Extract<FsOp, { op: "searchGrep" }>,
		limit: number
	): GrepFileState["hits"] | null => {
		let fd: number | null = null;
		try {
			fd = fs.openSync(file, readFlags + fs.constants.O_NOFOLLOW);
			const st = fs.fstatSync(fd);
			// O_NOFOLLOW guards only the last component: an intermediate
			// directory swapped for a symlink since the walk must not let the
			// read escape the root.
			if (
				!(st.isFile() && fdWithin(fd, op.root)) ||
				st.size > op.maxFileBytes
			) {
				return null;
			}
			return grepOpenFile(fd, op, {
				hits: [],
				limit,
				lineNo: 0,
				needle: op.caseSensitive ? op.needle : op.needle.toLowerCase(),
			});
		} catch {
			return null;
		} finally {
			if (fd !== null) {
				fs.closeSync(fd);
			}
		}
	};
	const searchGrep = (op: Extract<FsOp, { op: "searchGrep" }>): SearchGrep => {
		const hits: SearchGrepHit[] = [];
		for (let index = 0; index < op.files.length; index += 1) {
			const left = op.maxMatches - hits.length;
			if (left <= 0 || Date.now() >= op.deadline) {
				return { hits, truncated: true };
			}
			const found = grepFile(
				op.files[index] as string,
				op,
				Math.min(op.maxMatchesPerFile, left)
			);
			for (const hit of found ?? []) {
				hits.push({ file: index, line: hit.line, text: hit.text });
			}
		}
		return { hits, truncated: false };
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
			case "readText":
				result = readText(op);
				break;
			case "readChunk":
				result = readChunk(op);
				break;
			case "stat":
				result = describe(op.path, op.rel, op.text);
				break;
			case "list":
				result = list(op);
				break;
			case "worldScan":
				result = worldScan(op);
				break;
			case "findLevelRoots":
				result = findLevelRoots(op);
				break;
			case "crashReport":
				result = crashReport(op);
				break;
			case "searchWalk":
				result = searchWalk(op);
				break;
			case "searchGrep":
				result = searchGrep(op);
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

const AGENT_CODE_PREFIX = "agent:";

/** An `agent:<code>` helper error becomes that AgentError; errno codes stay FsOpErrors. */
function helperError(error: { code: string | null; message: string }): Error {
	if (error.code?.startsWith(AGENT_CODE_PREFIX)) {
		const code = RpcErrorCodeSchema.safeParse(
			error.code.slice(AGENT_CODE_PREFIX.length)
		);
		return new AgentError(code.success ? code.data : "internal", error.message);
	}
	return new FsOpError(error.message, error.code);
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
			throw helperError(parsed.error);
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

/** Run one read op in the helper (as `owner` when the agent is root). */
export async function runFsRead<T extends FsOpResult>(
	owner: Owner | null,
	op: Extract<
		FsOp,
		{
			op:
				| "readText"
				| "readChunk"
				| "stat"
				| "list"
				| "worldScan"
				| "findLevelRoots"
				| "crashReport"
				| "searchWalk"
				| "searchGrep";
		}
	>
): Promise<T> {
	const [result] = await runFsOps(owner, [op]);
	return result as T;
}
