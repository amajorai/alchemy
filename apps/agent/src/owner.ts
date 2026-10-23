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
