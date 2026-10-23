import {
	chmod,
	lstat,
	mkdir,
	readdir,
	readlink,
	rename,
	rm,
	unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AgentError } from "./errors";
import { createLogger } from "./log";
import { chownPath, type Owner } from "./owner";
import { isWithin, type SafePath } from "./paths";
import { exec, lastLine, randomId } from "./util";

const WINDOWS_DRIVE = /^[a-zA-Z]:\//;

const log = createLogger("archive");

export type ArchiveKind = "zip" | "tar";

const ZIP_EXT = /\.zip$/i;
const TAR_EXT = /\.(tar|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2?|tar\.zst)$/i;
const COMPRESS_TAR_EXT = /\.(tar\.gz|tgz)$/i;
const COMPRESS_PLAIN_TAR_EXT = /\.tar$/i;
const ARCHIVE_TIMEOUT_MS = 60 * 60 * 1000;

export function archiveKind(name: string): ArchiveKind | null {
	if (ZIP_EXT.test(name)) {
		return "zip";
	}
	if (TAR_EXT.test(name)) {
		return "tar";
	}
	return null;
}

/** Create a .zip / .tar.gz / .tgz / .tar archive of root-relative sources. */
export async function compressPaths(
	root: string,
	sources: SafePath[],
	destAbs: string
): Promise<void> {
	const isZip = ZIP_EXT.test(destAbs);
	const isTarGz = COMPRESS_TAR_EXT.test(destAbs);
	const isTar = COMPRESS_PLAIN_TAR_EXT.test(destAbs);
	if (!(isZip || isTarGz || isTar)) {
		throw new AgentError(
			"invalid_params",
			"Destination must end with .zip, .tar.gz, .tgz or .tar"
		);
	}
	// Relative names prefixed with ./ so none can be mistaken for an option.
	const rels = sources.map((s) => `./${s.rel}`);
	const temp = join(
		dirname(destAbs),
		`.alchemy-tmp-${randomId()}${isZip ? ".zip" : ".tar"}`
	);
	try {
		let result: Awaited<ReturnType<typeof exec>>;
		if (isZip) {
			result = await exec(
				[
					"zip",
					"-r",
					"-y",
					"-q",
					temp,
					...rels,
					"-x",
					"*.alchemy-upload-*",
					"*.alchemy-tmp-*",
				],
				{ cwd: root, timeoutMs: ARCHIVE_TIMEOUT_MS }
			);
		} else {
			result = await exec(
				[
					"tar",
					isTarGz ? "-czf" : "-cf",
					temp,
					"--exclude=*.alchemy-upload-*",
					"--exclude=*.alchemy-tmp-*",
					"-C",
					root,
					"--",
					...rels,
				],
				{ timeoutMs: ARCHIVE_TIMEOUT_MS }
			);
		}
		// tar exits 1 when files changed while being read (live game data).
		const ok = result.code === 0 || (!isZip && result.code === 1);
		if (!ok) {
			throw new AgentError(
				"internal",
				`Compression failed: ${lastLine(result.stderr) || `exit ${result.code}`}`
			);
		}
		await rename(temp, destAbs);
	} finally {
		await rm(temp, { force: true });
	}
}

/** True when an archive member name is absolute or contains a `..` segment. */
export function isUnsafeMemberName(name: string): boolean {
	if (name.includes("\0")) {
		return true;
	}
	const normalized = name.replaceAll("\\", "/");
	if (normalized.startsWith("/") || WINDOWS_DRIVE.test(normalized)) {
		return true;
	}
	return normalized.split("/").includes("..");
}

async function listMembers(
	archive: string,
	kind: ArchiveKind
): Promise<string[]> {
	const result =
		kind === "zip"
			? await exec(["unzip", "-Z1", archive], { timeoutMs: ARCHIVE_TIMEOUT_MS })
			: await exec(["tar", "-tf", archive], { timeoutMs: ARCHIVE_TIMEOUT_MS });
	if (result.code !== 0) {
		throw new AgentError(
			"invalid_params",
			`Not a readable ${kind} archive: ${lastLine(result.stderr) || `exit ${result.code}`}`
		);
	}
	return result.stdout.split("\n").filter((line) => line.length > 0);
}

/**
 * Walk an extracted tree: remove symlinks whose target is absolute or escapes
 * `jail`, remove device nodes/FIFOs/sockets, and strip setuid/setgid bits.
 * Returns the number of skipped entries.
 */
export async function sanitizeTree(dir: string, jail: string): Promise<number> {
	let skipped = 0;
	const entries = await readdir(dir);
	for (const name of entries) {
		const path = join(dir, name);
		const st = await lstat(path);
		if (st.isSymbolicLink()) {
			const target = await readlink(path);
			const resolvedTarget = resolve(dirname(path), target);
			if (isAbsolute(target) || !isWithin(resolvedTarget, jail)) {
				await unlink(path);
				skipped += 1;
			}
		} else if (st.isDirectory()) {
			skipped += await sanitizeTree(path, jail);
		} else if (st.isFile()) {
			if (st.mode & 0o6000) {
				await chmod(path, st.mode & 0o1777);
			}
		} else {
			await rm(path, { force: true });
			skipped += 1;
		}
	}
	return skipped;
}

/**
 * Move every entry of `from` into `to`, merging directories and replacing
 * files. Never follows symlinks in the destination (a destination symlink is
 * replaced, not written through).
 */
export async function mergeInto(from: string, to: string): Promise<void> {
	const entries = await readdir(from);
	for (const name of entries) {
		const src = join(from, name);
		const dst = join(to, name);
		const srcStat = await lstat(src);
		let dstStat: Awaited<ReturnType<typeof lstat>> | null = null;
		try {
			dstStat = await lstat(dst);
		} catch {
			dstStat = null;
		}
		if (dstStat === null) {
			await rename(src, dst);
		} else if (srcStat.isDirectory() && dstStat.isDirectory()) {
			await mergeInto(src, dst);
		} else {
			await rm(dst, { force: true, recursive: true });
			await rename(src, dst);
		}
	}
}

export interface ExtractOptions {
	archive: string;
	destination: string;
	owner: Owner | null;
	/** Real path of the data root; the staging dir is created directly inside it. */
	root: string;
}

/** Zip-slip safe extraction: list + validate, extract to staging, sanitize, merge. */
export async function extractArchive(options: ExtractOptions): Promise<void> {
	const kind = archiveKind(options.archive);
	if (!kind) {
		throw new AgentError(
			"unsupported",
			"Unsupported archive type (use .zip, .tar, .tar.gz or .tgz)"
		);
	}
	const members = await listMembers(options.archive, kind);
	const unsafe = members.find(isUnsafeMemberName);
	if (unsafe !== undefined) {
		throw new AgentError(
			"invalid_params",
			`Archive contains an unsafe path: ${unsafe.slice(0, 200)}`
		);
	}
	const staging = join(options.root, `.alchemy-extract-${randomId()}`);
	await mkdir(staging, { mode: 0o700 });
	try {
		const result =
			kind === "zip"
				? await exec(
						["unzip", "-q", "-o", "-X", options.archive, "-d", staging],
						{
							timeoutMs: ARCHIVE_TIMEOUT_MS,
						}
					)
				: await exec(
						[
							"tar",
							"-xf",
							options.archive,
							"-C",
							staging,
							"--no-same-owner",
							"--no-same-permissions",
							"--no-overwrite-dir",
						],
						{ timeoutMs: ARCHIVE_TIMEOUT_MS }
					);
		// unzip exit 1 = warnings only.
		const ok = result.code === 0 || (kind === "zip" && result.code === 1);
		if (!ok) {
			throw new AgentError(
				"internal",
				`Extraction failed: ${lastLine(result.stderr) || `exit ${result.code}`}`
			);
		}
		await chmod(staging, 0o755);
		const skipped = await sanitizeTree(staging, staging);
		if (skipped > 0) {
			log.warn("skipped unsafe archive entries", { skipped });
		}
		await chownPath(staging, options.owner, true);
		await mergeInto(staging, options.destination);
	} finally {
		await rm(staging, { force: true, recursive: true });
	}
}
