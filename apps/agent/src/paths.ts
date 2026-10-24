import { lstat, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { AgentError, isErrno } from "./errors";

const MAX_PATH_LENGTH = 4096;
const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;
/** Name fragments of agent-internal temp files hidden from listings. */
export const INTERNAL_MARKERS = [
	".alchemy-upload-",
	".alchemy-tmp-",
	".alchemy-extract-",
	".alchemy-import-",
] as const;

export interface SafePath {
	/** Absolute host path. */
	abs: string;
	/** Normalized path relative to the root ("" is the root). */
	rel: string;
}

export interface ResolveOptions {
	/**
	 * When false, the final path component is not dereferenced (used for
	 * delete/rename/lstat of symlinks themselves). Intermediate components are
	 * always resolved. Default true.
	 */
	followFinal?: boolean;
}

/** True when `child` equals `root` or lies below it. */
export function isWithin(child: string, root: string): boolean {
	if (child === root) {
		return true;
	}
	const prefix = root.endsWith(sep) ? root : root + sep;
	return child.startsWith(prefix);
}

/** Validate a client supplied relative path and split it into segments. */
export function normalizeRelative(rel: string): string[] {
	if (typeof rel !== "string") {
		throw new AgentError("invalid_path", "Path must be a string");
	}
	if (rel.includes("\0")) {
		throw new AgentError("invalid_path", "Path contains a NUL byte");
	}
	if (rel.length > MAX_PATH_LENGTH) {
		throw new AgentError("invalid_path", "Path is too long");
	}
	if (rel.startsWith("/") || rel.startsWith("\\") || WINDOWS_DRIVE.test(rel)) {
		throw new AgentError("invalid_path", "Absolute paths are not allowed");
	}
	const segments = rel.split("/").filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) {
		throw new AgentError("invalid_path", "Path may not contain '..'");
	}
	return segments;
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) {
			return false;
		}
		throw error;
	}
}

/**
 * Resolve `rel` against `root` so that the result can never point outside
 * the root: absolute paths, NUL bytes and `..` are rejected, and the deepest
 * existing ancestor is realpath()ed so a symlink cannot escape. Components
 * below the deepest existing ancestor do not exist yet, so they cannot be
 * symlinks at check time.
 *
 * This is a first-line check only: the game process (and plugin/mod code in
 * its container) shares the data dir and can swap a directory for a symlink
 * between this check and the syscall that uses the returned path. Containment
 * against that race comes from running every mutation as the game's file
 * owner (see owned.ts), not from this realpath.
 */
export async function resolveSafePath(
	root: string,
	rel: string,
	options: ResolveOptions = {}
): Promise<SafePath> {
	const segments = normalizeRelative(rel);
	const realRoot = await realpath(root);
	const normalized = segments.join("/");
	if (segments.length === 0) {
		return { abs: realRoot, rel: "" };
	}
	const followFinal = options.followFinal ?? true;
	const resolveCount = followFinal ? segments.length : segments.length - 1;

	// Find the deepest existing ancestor among the components we must follow.
	let existing = resolveCount;
	while (
		existing > 0 &&
		!(await exists(join(realRoot, ...segments.slice(0, existing))))
	) {
		existing -= 1;
	}
	let base = realRoot;
	if (existing > 0) {
		try {
			base = await realpath(join(realRoot, ...segments.slice(0, existing)));
		} catch (error) {
			if (isErrno(error, "ENOENT") || isErrno(error, "ELOOP")) {
				// Dangling or looping symlink: refuse rather than write through it.
				throw new AgentError(
					"invalid_path",
					"Path traverses a broken symbolic link",
					{ cause: error }
				);
			}
			throw error;
		}
		if (!isWithin(base, realRoot)) {
			throw new AgentError(
				"invalid_path",
				"Path resolves outside the data directory"
			);
		}
	}
	const abs = join(base, ...segments.slice(existing));
	if (!isWithin(abs, realRoot)) {
		throw new AgentError(
			"invalid_path",
			"Path resolves outside the data directory"
		);
	}
	return { abs, rel: normalized };
}

/** Throws if the resolved path is the data root itself. */
export function assertNotRoot(path: SafePath, action: string): void {
	if (path.rel === "") {
		throw new AgentError(
			"invalid_path",
			`Cannot ${action} the data root directory`
		);
	}
}

export function isInternalName(name: string): boolean {
	return INTERNAL_MARKERS.some((marker) => name.includes(marker));
}
