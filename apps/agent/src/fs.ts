import { lchown, lstat, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { FileEntry } from "@alchemy/shared/protocol";
import {
	FILE_CHUNK_BYTES,
	TEXT_FILE_MAX_BYTES,
} from "@alchemy/shared/protocol";
import { compressPaths, extractArchive } from "./archive";
import { AgentError, isErrno, toAgentError } from "./errors";
import {
	dropsTo,
	type FsOp,
	type FsOpResult,
	type OwnedChunk,
	type OwnedText,
	runFsOps,
	runFsRead,
	type TextSniff,
} from "./owned";
import type { Owner } from "./owner";
import {
	assertNotRoot,
	INTERNAL_MARKERS,
	isWithin,
	resolveSafePath,
	type SafePath,
} from "./paths";
import { type PullGuard, pullUrl } from "./pull";
import { randomId } from "./util";

export const MAX_TEXT_BYTES = TEXT_FILE_MAX_BYTES;
const MAX_LIST_ENTRIES = 10_000;
/** `editable` = a regular file up to MAX_TEXT_BYTES with no NUL in its first 8 KiB. */
const TEXT_SNIFF: TextSniff = { maxBytes: MAX_TEXT_BYTES, sniffBytes: 8192 };

function joinRel(parent: string, name: string): string {
	return parent === "" ? name : `${parent}/${name}`;
}

/** Refuses disk-heavy work (uploads, extracts, archives) on a full Volume (v3 H9). */
export interface DiskGuard {
	/** Throws `AgentError("disk_full")` when the Volume is at or above the limit. */
	assertNotFull: (action: string) => Promise<void>;
}

export interface FileManagerOptions {
	disk?: DiskGuard;
	/** v6 L15: extra targets `fs.pull` refuses (this host's addresses). */
	pullGuard?: PullGuard;
}

/**
 * File manager scoped to the game data directory. All paths are untrusted.
 *
 * Every read (list, stat, readText, readChunk) and every mutation runs in
 * the owned helper as the game's file owner (v3 H3, see owned.ts), so a
 * symlink swapped in after the realpath check can only reach what that uid
 * can already read, never the agent's env file or other root-only files.
 */
export class FileManager {
	readonly root: string;
	private readonly getOwner: () => Owner | null;
	private readonly disk: DiskGuard | undefined;
	private readonly pullGuard: PullGuard;

	constructor(
		root: string,
		getOwner: () => Owner | null,
		options: FileManagerOptions = {}
	) {
		this.root = root;
		this.getOwner = getOwner;
		this.disk = options.disk;
		this.pullGuard = options.pullGuard ?? {};
	}

	/** Throws `disk_full` when the Volume is (nearly) full; no-op without a guard. */
	async assertDiskNotFull(action: string): Promise<void> {
		await this.disk?.assertNotFull(action);
	}

	resolve(rel: string, followFinal = true): Promise<SafePath> {
		return resolveSafePath(this.root, rel, { followFinal });
	}

	owner(): Owner | null {
		return this.getOwner();
	}

	/**
	 * Run mutating operations as the game's file owner (see owned.ts). The
	 * data root itself is handed to the owner first so it can create entries
	 * at the top level; its parent is root-owned, so this chown cannot race.
	 */
	async runOps(ops: FsOp[]): Promise<FsOpResult[]> {
		const owner = this.owner();
		if (dropsTo(owner)) {
			const realRoot = (await this.resolve("")).abs;
			const st = await lstat(realRoot);
			if (st.uid !== owner.uid || st.gid !== owner.gid) {
				await lchown(realRoot, owner.uid, owner.gid);
			}
		}
		return await runFsOps(owner, ops);
	}

	private async wrap<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (error) {
			throw toAgentError(error);
		}
	}

	list(rel: string): Promise<{ entries: FileEntry[] }> {
		return this.wrap(async () => {
			const dir = await this.resolve(rel);
			const entries = await runFsRead<FileEntry[]>(this.owner(), {
				hide: [...INTERNAL_MARKERS],
				max: MAX_LIST_ENTRIES,
				op: "list",
				path: dir.abs,
				rel: dir.rel,
				text: TEXT_SNIFF,
			});
			entries.sort((a, b) => {
				const ad = a.type === "directory" ? 0 : 1;
				const bd = b.type === "directory" ? 0 : 1;
				if (ad !== bd) {
					return ad - bd;
				}
				return a.name.localeCompare(b.name, "en", { numeric: true });
			});
			return { entries };
		});
	}

	stat(rel: string): Promise<FileEntry> {
		return this.wrap(async () => {
			const target = await this.resolve(rel, false);
			return await runFsRead<FileEntry>(this.owner(), {
				op: "stat",
				path: target.abs,
				rel: target.rel,
				text: TEXT_SNIFF,
			});
		});
	}

	readText(rel: string): Promise<OwnedText> {
		return this.wrap(async () => {
			const target = await this.resolve(rel);
			return await runFsRead<OwnedText>(this.owner(), {
				maxBytes: MAX_TEXT_BYTES,
				op: "readText",
				path: target.abs,
			});
		});
	}

	writeText(rel: string, content: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const bytes = Buffer.byteLength(content, "utf8");
			if (bytes > MAX_TEXT_BYTES) {
				throw new AgentError("too_large", "Content is larger than 5 MiB");
			}
			const target = await this.resolve(rel);
			assertNotRoot(target, "overwrite");
			let mode: number | undefined;
			try {
				const st = await stat(target.abs);
				if (st.isDirectory()) {
					throw new AgentError("invalid_path", "Path is a directory");
				}
				mode = st.mode & 0o777;
			} catch (error) {
				if (!isErrno(error, "ENOENT")) {
					throw error;
				}
				await this.mkdirp(dirname(target.abs));
			}
			await this.runOps([
				{
					data: Buffer.from(content, "utf8").toString("base64"),
					mode: mode ?? null,
					op: "write",
					path: target.abs,
					temp: `${target.abs}.alchemy-tmp-${randomId()}`,
				},
			]);
			return { ok: true as const };
		});
	}

	readChunk(
		rel: string,
		offset: number,
		length: number
	): Promise<{ bytesRead: number; data: string; eof: boolean; size: number }> {
		return this.wrap(async () => {
			const target = await this.resolve(rel);
			const chunk = await runFsRead<OwnedChunk>(this.owner(), {
				length: Math.min(length, FILE_CHUNK_BYTES),
				offset,
				op: "readChunk",
				path: target.abs,
			});
			return {
				...chunk,
				eof: offset + chunk.bytesRead >= chunk.size,
			};
		});
	}

	/** mkdir -p inside the root, as the file owner. */
	async mkdirp(abs: string): Promise<void> {
		await this.runOps([{ op: "mkdirp", path: abs }]);
	}

	mkdir(rel: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const target = await this.resolve(rel);
			assertNotRoot(target, "create");
			try {
				const st = await stat(target.abs);
				if (st.isDirectory()) {
					return { ok: true as const };
				}
				throw new AgentError("already_exists", "A file with that name exists");
			} catch (error) {
				if (!isErrno(error, "ENOENT")) {
					throw error;
				}
			}
			await this.mkdirp(target.abs);
			return { ok: true as const };
		});
	}

	rename(from: string, to: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const source = await this.resolve(from, false);
			const dest = await this.resolve(to, false);
			assertNotRoot(source, "rename");
			assertNotRoot(dest, "replace");
			await lstat(source.abs);
			if (isWithin(dest.abs, source.abs)) {
				throw new AgentError(
					"invalid_path",
					"Cannot move a directory into itself"
				);
			}
			if (await pathExists(dest.abs)) {
				throw new AgentError("already_exists", "Destination already exists");
			}
			await this.runOps([
				{ op: "mkdirp", path: dirname(dest.abs) },
				{ from: source.abs, op: "rename", to: dest.abs },
			]);
			return { ok: true as const };
		});
	}

	copy(from: string, to: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const source = await this.resolve(from);
			const dest = await this.resolve(to, false);
			assertNotRoot(dest, "replace");
			if (isWithin(dest.abs, source.abs)) {
				throw new AgentError(
					"invalid_path",
					"Cannot copy a directory into itself"
				);
			}
			if (await pathExists(dest.abs)) {
				throw new AgentError("already_exists", "Destination already exists");
			}
			await this.runOps([
				{ op: "mkdirp", path: dirname(dest.abs) },
				{ from: source.abs, op: "copy", to: dest.abs },
			]);
			return { ok: true as const };
		});
	}

	delete(paths: string[]): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const targets: SafePath[] = [];
			for (const rel of paths) {
				const target = await this.resolve(rel, false);
				assertNotRoot(target, "delete");
				targets.push(target);
			}
			for (const target of targets) {
				await lstat(target.abs);
			}
			await this.runOps(
				targets.map((target) => ({ op: "remove", path: target.abs }))
			);
			return { ok: true as const };
		});
	}

	chmod(rel: string, mode: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const target = await this.resolve(rel);
			assertNotRoot(target, "chmod");
			// Never allow setuid/setgid bits; keep the sticky bit.
			const parsed = Number.parseInt(mode, 8) & 0o1777;
			await this.runOps([{ mode: parsed, op: "chmod", path: target.abs }]);
			return { ok: true as const };
		});
	}

	compress(paths: string[], destination: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			await this.assertDiskNotFull("create archives");
			const sources: SafePath[] = [];
			for (const rel of paths) {
				const source = await this.resolve(rel, false);
				assertNotRoot(source, "compress");
				await lstat(source.abs);
				sources.push(source);
			}
			const dest = await this.resolve(destination);
			assertNotRoot(dest, "replace");
			if (await pathExists(dest.abs)) {
				throw new AgentError("already_exists", "Destination already exists");
			}
			await this.mkdirp(dirname(dest.abs));
			await compressPaths(this, sources, dest.abs);
			return { ok: true as const };
		});
	}

	extract(rel: string, destination: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			await this.assertDiskNotFull("extract archives");
			const archive = await this.resolve(rel);
			const st = await stat(archive.abs);
			if (!st.isFile()) {
				throw new AgentError("invalid_path", "Archive is not a regular file");
			}
			const dest = await this.resolve(destination);
			try {
				const destStat = await stat(dest.abs);
				if (!destStat.isDirectory()) {
					throw new AgentError(
						"invalid_path",
						"Destination is not a directory"
					);
				}
			} catch (error) {
				if (!isErrno(error, "ENOENT")) {
					throw error;
				}
				await this.mkdirp(dest.abs);
			}
			const realRoot = (await this.resolve("")).abs;
			await extractArchive(this, {
				archive: archive.abs,
				destination: dest.abs,
				root: realRoot,
			});
			return { ok: true as const };
		});
	}

	pull(rel: string, url: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			await this.assertDiskNotFull("download files");
			let target = await this.resolve(rel);
			// Pulling into an existing directory saves the file inside it.
			try {
				const st = await stat(target.abs);
				if (st.isDirectory()) {
					const name = fileNameFromUrl(url);
					target = await this.resolve(joinRel(target.rel, name));
				}
			} catch (error) {
				if (!isErrno(error, "ENOENT")) {
					throw error;
				}
			}
			assertNotRoot(target, "replace");
			await this.mkdirp(dirname(target.abs));
			await pullUrl(this, url, target.abs, this.pullGuard);
			return { ok: true as const };
		});
	}
}

const SAFE_NAME = /[^a-zA-Z0-9._-]+/g;
const LEADING_DOTS = /^\.+/;

function fileNameFromUrl(url: string): string {
	try {
		const last = decodeURIComponent(
			new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? ""
		);
		const cleaned = last.replace(SAFE_NAME, "_").replace(LEADING_DOTS, "");
		return cleaned.slice(0, 200) || "download";
	} catch {
		return "download";
	}
}

export async function pathExists(abs: string): Promise<boolean> {
	try {
		await lstat(abs);
		return true;
	} catch (error) {
		if (isErrno(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}
