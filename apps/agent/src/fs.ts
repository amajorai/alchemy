import {
	chmod,
	cp,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { FileEntry } from "@alchemy/shared/protocol";
import { FILE_CHUNK_BYTES } from "@alchemy/shared/protocol";
import { compressPaths, extractArchive } from "./archive";
import { AgentError, isErrno, toAgentError } from "./errors";
import { chownPath, type Owner } from "./owner";
import {
	assertNotRoot,
	isInternalName,
	isWithin,
	resolveSafePath,
	type SafePath,
} from "./paths";
import { pullUrl } from "./pull";
import { randomId } from "./util";

export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const SNIFF_BYTES = 8192;
const MAX_LIST_ENTRIES = 10_000;
const LIST_CONCURRENCY = 32;

async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next;
			next += 1;
			results[index] = await fn(items[index] as T);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker)
	);
	return results;
}

/** True when the first bytes of the file contain no NUL byte. */
async function looksTextual(abs: string): Promise<boolean> {
	try {
		const bytes = await Bun.file(abs).slice(0, SNIFF_BYTES).bytes();
		return !bytes.includes(0);
	} catch {
		return false;
	}
}

function joinRel(parent: string, name: string): string {
	return parent === "" ? name : `${parent}/${name}`;
}

/** Build a FileEntry for an absolute path (lstat based: symlinks are reported as such). */
export async function describeEntry(
	abs: string,
	rel: string
): Promise<FileEntry> {
	const st = await lstat(abs);
	let type: FileEntry["type"] = "file";
	if (st.isSymbolicLink()) {
		type = "symlink";
	} else if (st.isDirectory()) {
		type = "directory";
	}
	const editable =
		type === "file" &&
		st.isFile() &&
		st.size <= MAX_TEXT_BYTES &&
		(await looksTextual(abs));
	return {
		editable,
		mode: (st.mode & 0o777).toString(8).padStart(3, "0"),
		modifiedAt: Math.round(st.mtimeMs),
		name: rel === "" ? "" : basename(rel),
		path: rel,
		size: type === "directory" ? 0 : st.size,
		type,
	};
}

/** File manager scoped to the game data directory. All paths are untrusted. */
export class FileManager {
	readonly root: string;
	private readonly getOwner: () => Owner | null;

	constructor(root: string, getOwner: () => Owner | null) {
		this.root = root;
		this.getOwner = getOwner;
	}

	resolve(rel: string, followFinal = true): Promise<SafePath> {
		return resolveSafePath(this.root, rel, { followFinal });
	}

	owner(): Owner | null {
		return this.getOwner();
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
			const st = await stat(dir.abs);
			if (!st.isDirectory()) {
				throw new AgentError("invalid_path", "Path is not a directory");
			}
			const names = (await readdir(dir.abs))
				.filter((name) => !isInternalName(name))
				.slice(0, MAX_LIST_ENTRIES);
			const entries = await mapLimit(names, LIST_CONCURRENCY, async (name) => {
				try {
					return await describeEntry(
						`${dir.abs}/${name}`,
						joinRel(dir.rel, name)
					);
				} catch {
					return null; // Vanished between readdir and lstat.
				}
			});
			const present = entries.filter((e): e is FileEntry => e !== null);
			present.sort((a, b) => {
				const ad = a.type === "directory" ? 0 : 1;
				const bd = b.type === "directory" ? 0 : 1;
				if (ad !== bd) {
					return ad - bd;
				}
				return a.name.localeCompare(b.name, "en", { numeric: true });
			});
			return { entries: present };
		});
	}

	stat(rel: string): Promise<FileEntry> {
		return this.wrap(async () => {
			const target = await this.resolve(rel, false);
			return await describeEntry(target.abs, target.rel);
		});
	}

	readText(rel: string): Promise<{ content: string; size: number }> {
		return this.wrap(async () => {
			const target = await this.resolve(rel);
			const st = await stat(target.abs);
			if (!st.isFile()) {
				throw new AgentError("invalid_path", "Path is not a regular file");
			}
			if (st.size > MAX_TEXT_BYTES) {
				throw new AgentError(
					"too_large",
					"File is larger than 5 MiB; download it instead"
				);
			}
			const content = await Bun.file(target.abs).text();
			return { content, size: st.size };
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
			const temp = `${target.abs}.alchemy-tmp-${randomId()}`;
			try {
				await writeFile(temp, content, { encoding: "utf8", flag: "wx" });
				if (mode !== undefined) {
					await chmod(temp, mode);
				}
				await chownPath(temp, this.owner());
				await rename(temp, target.abs);
			} catch (error) {
				await rm(temp, { force: true });
				throw error;
			}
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
			const handle = await open(target.abs, "r");
			try {
				const st = await handle.stat();
				if (!st.isFile()) {
					throw new AgentError("invalid_path", "Path is not a regular file");
				}
				const want = Math.max(
					0,
					Math.min(length, FILE_CHUNK_BYTES, st.size - offset)
				);
				const buffer = Buffer.alloc(want);
				let bytesRead = 0;
				while (bytesRead < want) {
					const { bytesRead: n } = await handle.read(
						buffer,
						bytesRead,
						want - bytesRead,
						offset + bytesRead
					);
					if (n === 0) {
						break;
					}
					bytesRead += n;
				}
				return {
					bytesRead,
					data: buffer.subarray(0, bytesRead).toString("base64"),
					eof: offset + bytesRead >= st.size,
					size: st.size,
				};
			} finally {
				await handle.close();
			}
		});
	}

	/** mkdir -p inside the root, chowning every directory created. */
	async mkdirp(abs: string): Promise<void> {
		const first = await mkdir(abs, { recursive: true });
		if (first) {
			// chown each newly created directory from `first` down to `abs`.
			let current = abs;
			const created: string[] = [];
			while (isWithin(current, first)) {
				created.push(current);
				if (current === first) {
					break;
				}
				current = dirname(current);
			}
			for (const dir of created) {
				await chownPath(dir, this.owner());
			}
		}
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
			await this.mkdirp(dirname(dest.abs));
			await rename(source.abs, dest.abs);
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
			await this.mkdirp(dirname(dest.abs));
			await cp(source.abs, dest.abs, {
				errorOnExist: true,
				force: false,
				preserveTimestamps: true,
				recursive: true,
				verbatimSymlinks: true,
			});
			await chownPath(dest.abs, this.owner(), true);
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
			for (const target of targets) {
				await rm(target.abs, { force: true, recursive: true });
			}
			return { ok: true as const };
		});
	}

	chmod(rel: string, mode: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
			const target = await this.resolve(rel);
			assertNotRoot(target, "chmod");
			// Never allow setuid/setgid bits; keep the sticky bit.
			const parsed = Number.parseInt(mode, 8) & 0o1777;
			await chmod(target.abs, parsed);
			return { ok: true as const };
		});
	}

	compress(paths: string[], destination: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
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
			await compressPaths(this.root, sources, dest.abs);
			await chownPath(dest.abs, this.owner());
			return { ok: true as const };
		});
	}

	extract(rel: string, destination: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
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
			await extractArchive({
				archive: archive.abs,
				destination: dest.abs,
				owner: this.owner(),
				root: realRoot,
			});
			return { ok: true as const };
		});
	}

	pull(rel: string, url: string): Promise<{ ok: true }> {
		return this.wrap(async () => {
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
			await pullUrl(url, target.abs);
			await chownPath(target.abs, this.owner());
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
