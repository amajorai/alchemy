import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** New random agent token (32 bytes, base64url, 43 chars). */
export function generateAgentToken(): string {
	return randomBytes(32).toString("base64url");
}

/** sha256 hex digest; the control plane only ever stores this. */
export function hashToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Timing-safe check of a presented token against stored sha256 hashes.
 * Returns the index of the matching hash, or -1.
 */
export function matchTokenHash(
	token: string,
	hashes: readonly (string | null | undefined)[]
): number {
	const presented = Buffer.from(hashToken(token), "hex");
	let match = -1;
	hashes.forEach((stored, index) => {
		if (!stored || stored.length !== presented.length * 2) {
			return;
		}
		const expected = Buffer.from(stored, "hex");
		// Compare every candidate (no early exit) to keep timing independent of position.
		if (
			expected.length === presented.length &&
			timingSafeEqual(expected, presented) &&
			match === -1
		) {
			match = index;
		}
	});
	return match;
}

export function verifyToken(
	token: string,
	hash: string | null | undefined
): boolean {
	return matchTokenHash(token, [hash]) === 0;
}
