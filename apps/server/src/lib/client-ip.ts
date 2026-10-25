import { isIP } from "node:net";

import type { Context } from "hono";
import { getConnInfo } from "hono/bun";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** `::ffff:1.2.3.4` -> `1.2.3.4`; other addresses unchanged (lower-cased). */
export function normalizeIp(ip: string): string {
	const trimmed = ip.trim().toLowerCase();
	return IPV4_MAPPED.exec(trimmed)?.[1] ?? trimmed;
}

export function isLoopback(ip: string): boolean {
	return LOOPBACK.has(ip) || ip.startsWith("127.");
}

/**
 * Client address of a request. `X-Forwarded-For` is only trusted when the
 * socket peer is loopback (the platform's reverse proxy on the same host),
 * and then its last entry (the one that proxy appended) is used (v3 H10).
 * Returns "" when the peer is unknown (e.g. `app.request` in tests).
 */
export function clientIp(c: Context): string {
	let peer = "";
	try {
		peer = normalizeIp(getConnInfo(c).remote.address ?? "");
	} catch {
		peer = "";
	}
	if (!(peer && isLoopback(peer))) {
		return peer;
	}
	const forwarded = c.req
		.header("x-forwarded-for")
		?.split(",")
		.map((entry) => normalizeIp(entry))
		.filter((entry) => isIP(entry) !== 0);
	return forwarded?.at(-1) ?? peer;
}

/** First four hextets of an IPv6 address (its /64), or null. */
export function ipv6Prefix64(ip: string): string | null {
	if (isIP(ip) !== 6) {
		return null;
	}
	const [head = "", tail = ""] = ip.toLowerCase().split("::");
	const headParts = head ? head.split(":") : [];
	const tailParts = tail ? tail.split(":") : [];
	const missing = 8 - headParts.length - tailParts.length;
	const parts = ip.includes("::")
		? [
				...headParts,
				...new Array<string>(Math.max(0, missing)).fill("0"),
				...tailParts,
			]
		: headParts;
	if (parts.length !== 8) {
		return null;
	}
	return parts
		.slice(0, 4)
		.map((part) => Number.parseInt(part || "0", 16).toString(16))
		.join(":");
}

/**
 * Whether `remote` matches one of the server's known addresses: an exact
 * IPv4/IPv6 match, or the same IPv6 /64 as one of the IPv6 addresses.
 */
export function ipMatches(
	remote: string,
	known: readonly (string | null | undefined)[]
): boolean {
	const ip = normalizeIp(remote);
	const prefix = ipv6Prefix64(ip);
	return known.some((candidate) => {
		if (!candidate) {
			return false;
		}
		const value = normalizeIp(candidate);
		if (value === ip) {
			return true;
		}
		return prefix !== null && ipv6Prefix64(value) === prefix;
	});
}

/**
 * Rate-limit key for a client address: its /64 for IPv6 (one allocation can
 * rotate through 2^64 source addresses), the normalised address otherwise,
 * and "unknown" for an empty one.
 */
export function rateLimitKey(ip: string): string {
	const normalized = normalizeIp(ip);
	if (!normalized) {
		return "unknown";
	}
	const prefix = ipv6Prefix64(normalized);
	return prefix === null ? normalized : `${prefix}::/64`;
}
