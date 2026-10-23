import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { normalizeIp } from "./client-ip";

/** Resolves a host name to its addresses (injectable for tests). */
export type HostResolver = (host: string) => Promise<string[]>;

export const resolveHost: HostResolver = async (host) => {
	const records = await lookup(host, { all: true, verbatim: true });
	return records.map((record) => record.address);
};

/** Non-public IPv4 ranges as [network, prefix length]. */
const PRIVATE_V4: readonly [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	// CGNAT
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	// Link-local, including the cloud metadata service
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	// Documentation ranges
	["192.0.2.0", 24],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	// Multicast and reserved
	["224.0.0.0", 3],
];

/**
 * Non-public IPv6 ranges as [network, prefix length]. Ranges that embed an
 * IPv4 address (mapped, compatible, NAT64, 6to4) are checked separately
 * against PRIVATE_V4.
 */
const PRIVATE_V6: readonly [string, number][] = [
	// Discard-only
	["100::", 64],
	// Teredo (embeds an obfuscated IPv4 address) and documentation
	["2001::", 32],
	["2001:db8::", 32],
	// NAT64 local-use
	["64:ff9b:1::", 48],
	// Unique local
	["fc00::", 7],
	// Link-local and the deprecated site-local
	["fe80::", 10],
	["fec0::", 10],
	// Multicast
	["ff00::", 8],
];

const OCTET = 256;
const HEXTET = 0x1_00_00;
const HEXTET_BITS = 16;
const HEXTETS = 8;
const MAPPED_MARKER = 0xff_ff;
const NAT64_PREFIX = [0x64, 0xff_9b, 0, 0, 0, 0] as const;
const SIX_TO_FOUR = 0x20_02;
const ZONE_ID = /%.*$/;
const BRACKETS = /^\[|\]$/g;

function ipv4ToNumber(ip: string): number {
	return ip.split(".").reduce((acc, part) => acc * OCTET + Number(part), 0);
}

/** Whether `ip` lies in `network/prefix` (arithmetic, no bitwise operators). */
function inRange(ip: number, network: string, prefix: number): boolean {
	const block = 2 ** (32 - prefix);
	return Math.floor(ip / block) === Math.floor(ipv4ToNumber(network) / block);
}

function isPrivateV4(value: number): boolean {
	return PRIVATE_V4.some(([network, prefix]) =>
		inRange(value, network, prefix)
	);
}

/** Two hextets -> the IPv4 address they encode, as a number. */
function hextetsToV4(high: number, low: number): number {
	return high * HEXTET + low;
}

/**
 * Expand an IPv6 address (compressed, or with a dotted IPv4 tail) to its
 * eight hextets. Returns null for input that is not IPv6.
 */
export function expandIpv6(address: string): number[] | null {
	const ip = address.replace(ZONE_ID, "").toLowerCase();
	if (isIP(ip) !== 6) {
		return null;
	}
	let text = ip;
	const lastColon = text.lastIndexOf(":");
	const tail = text.slice(lastColon + 1);
	if (isIP(tail) === 4) {
		const v4 = ipv4ToNumber(tail);
		const high = Math.floor(v4 / HEXTET);
		text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${(v4 - high * HEXTET).toString(16)}`;
	}
	const [head = "", rest] = text.split("::");
	const parse = (part: string): number[] =>
		part === ""
			? []
			: part.split(":").map((hextet) => Number.parseInt(hextet, 16));
	const left = parse(head);
	if (rest === undefined) {
		return left.length === HEXTETS ? left : null;
	}
	const right = parse(rest);
	const zeros = HEXTETS - left.length - right.length;
	if (zeros < 0) {
		return null;
	}
	return [...left, ...new Array<number>(zeros).fill(0), ...right];
}

/** Whether the hextets lie in `network/prefix`. */
function inV6Range(
	hextets: number[],
	network: string,
	prefix: number
): boolean {
	const net = expandIpv6(network);
	if (!net) {
		return false;
	}
	const whole = Math.floor(prefix / HEXTET_BITS);
	for (let i = 0; i < whole; i += 1) {
		if (hextets[i] !== net[i]) {
			return false;
		}
	}
	const bits = prefix - whole * HEXTET_BITS;
	if (bits === 0) {
		return true;
	}
	const block = 2 ** (HEXTET_BITS - bits);
	return (
		Math.floor((hextets[whole] ?? 0) / block) ===
		Math.floor((net[whole] ?? 0) / block)
	);
}

function allZero(hextets: readonly number[]): boolean {
	return hextets.every((hextet) => hextet === 0);
}

/**
 * The IPv4 address an IPv6 address embeds, when it is one of the
 * translation / transition forms that route to that IPv4 address:
 * mapped (::ffff:0:0/96), compatible (::/96), NAT64 (64:ff9b::/96) and
 * 6to4 (2002::/16).
 */
function embeddedV4(hextets: number[]): number | null {
	const [h0 = 0, h1 = 0, h2 = 0, , , h5 = 0, h6 = 0, h7 = 0] = hextets;
	const first80Zero = allZero(hextets.slice(0, 5));
	if (first80Zero && (h5 === MAPPED_MARKER || h5 === 0)) {
		return hextetsToV4(h6, h7);
	}
	if (NAT64_PREFIX.every((value, i) => hextets[i] === value)) {
		return hextetsToV4(h6, h7);
	}
	if (h0 === SIX_TO_FOUR) {
		return hextetsToV4(h1, h2);
	}
	return null;
}

function isPrivateV6(address: string): boolean {
	const hextets = expandIpv6(address);
	if (!hextets) {
		return true;
	}
	const v4 = embeddedV4(hextets);
	if (v4 !== null && isPrivateV4(v4)) {
		return true;
	}
	return PRIVATE_V6.some(([network, prefix]) =>
		inV6Range(hextets, network, prefix)
	);
}

/** Whether an address is loopback, private, link-local or otherwise non-public. */
export function isPrivateAddress(address: string): boolean {
	const ip = normalizeIp(address).replace(BRACKETS, "");
	if (isIP(ip) === 4) {
		return isPrivateV4(ipv4ToNumber(ip));
	}
	if (isIP(ip.replace(ZONE_ID, "")) === 6) {
		return isPrivateV6(ip);
	}
	return true;
}

/**
 * Refuse URLs whose host is (or resolves to) a non-public address, so
 * customer-supplied webhook URLs cannot reach the control plane's own
 * network (SSRF). Throws with a user-facing message; returns the vetted
 * addresses.
 */
export async function assertPublicUrl(
	url: string,
	resolver: HostResolver = resolveHost
): Promise<string[]> {
	const { hostname } = new URL(url);
	const host = hostname.replace(BRACKETS, "");
	const addresses = isIP(host) ? [host] : await resolver(host);
	if (addresses.length === 0) {
		throw new Error(`${host} does not resolve`);
	}
	if (addresses.some((address) => isPrivateAddress(address))) {
		throw new Error(`${host} resolves to a private address`);
	}
	return addresses;
}
