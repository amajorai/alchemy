import { lchown, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface Owner {
	gid: number;
	uid: number;
}

const OWNER_PATTERN = /^(\d+):(\d+)$/;

/** Parse "uid:gid". Returns null for anything else. */
export function parseOwner(value: string | null | undefined): Owner | null {
	const match = value ? OWNER_PATTERN.exec(value.trim()) : null;
	if (!(match?.[1] && match[2])) {
		return null;
	}
	return { gid: Number(match[2]), uid: Number(match[1]) };
}

function isRoot(): boolean {
	return typeof process.getuid === "function" && process.getuid() === 0;
}

/**
 * Chown a path (and optionally everything below it) to the game's file owner.
 * Only attempted when the agent runs as root; errors are ignored.
 */
export async function chownPath(
	path: string,
	owner: Owner | null,
	recursive = false
): Promise<void> {
	if (!(owner && isRoot())) {
		return;
	}
	try {
		await lchown(path, owner.uid, owner.gid);
		if (!recursive) {
			return;
		}
		const st = await lstat(path);
		if (!st.isDirectory()) {
			return;
		}
		const entries = await readdir(path);
		for (const entry of entries) {
			await chownPath(join(path, entry), owner, true);
		}
	} catch {
		// Ownership is best effort.
	}
}
