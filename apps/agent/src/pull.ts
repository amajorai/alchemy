import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { AgentError } from "./errors";
import { createOwnedFile, type OwnerScope } from "./owned";
import { randomId } from "./util";

export const MAX_PULL_BYTES = 20 * 1024 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 60_000;
const BRACKETS = /^\[|\]$/g;

function ipv4ToInt(ip: string): number {
	const parts = ip.split(".").map(Number);
	return (
		(((parts[0] ?? 0) << 24) |
			((parts[1] ?? 0) << 16) |
			((parts[2] ?? 0) << 8) |
			(parts[3] ?? 0)) >>>
		0
	);
}

const BLOCKED_V4: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

function isBlockedV4(ip: string): boolean {
	const value = ipv4ToInt(ip);
	return BLOCKED_V4.some(([base, bits]) => {
		const mask = bits === 0 ? 0 : (0xff_ff_ff_ff << (32 - bits)) >>> 0;
		return (value & mask) >>> 0 === (ipv4ToInt(base) & mask) >>> 0;
	});
}

/** Expand an IPv6 address into 8 16-bit groups. */
function expandV6(ip: string): number[] | null {
	let address = ip.toLowerCase();
	const zone = address.indexOf("%");
	if (zone !== -1) {
		address = address.slice(0, zone);
	}
	// Embedded IPv4 tail (::ffff:1.2.3.4)
	const lastColon = address.lastIndexOf(":");
	const tail = address.slice(lastColon + 1);
	let tailGroups: number[] = [];
	if (tail.includes(".")) {
		if (isIP(tail) !== 4) {
			return null;
		}
		const v = ipv4ToInt(tail);
		tailGroups = [v >>> 16, v & 0xff_ff];
		address = `${address.slice(0, lastColon + 1)}0:0`;
	}
	const [head, rest] = address.split("::") as [string, string | undefined];
	const headGroups = head ? head.split(":") : [];
	const restGroups = rest ? rest.split(":") : [];
	const missing = 8 - headGroups.length - restGroups.length;
	if (rest === undefined && missing !== 0) {
		return null;
	}
	const groups = [
		...headGroups,
		...new Array(Math.max(0, missing)).fill("0"),
		...restGroups,
	].map((g) => Number.parseInt(g || "0", 16));
	if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) {
		return null;
	}
	if (tailGroups.length === 2) {
		groups[6] = tailGroups[0] ?? 0;
		groups[7] = tailGroups[1] ?? 0;
	}
	return groups;
}

function isBlockedV6(ip: string): boolean {
	const g = expandV6(ip);
	if (!g) {
		return true;
	}
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
	const allZeroPrefix =
		g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
	// :: and ::1
	if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
		return true;
	}
	// IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
	if (allZeroPrefix && (g5 === 0xff_ff || g5 === 0)) {
		return isBlockedV4(`${g6 >>> 8}.${g6 & 0xff}.${g7 >>> 8}.${g7 & 0xff}`);
	}
	// NAT64 64:ff9b::/96
	if (
		g0 === 0x64 &&
		g1 === 0xff_9b &&
		g2 === 0 &&
		g3 === 0 &&
		g4 === 0 &&
		g5 === 0
	) {
		return isBlockedV4(`${g6 >>> 8}.${g6 & 0xff}.${g7 >>> 8}.${g7 & 0xff}`);
	}
	if ((g0 & 0xfe_00) === 0xfc_00) {
		return true; // ULA fc00::/7
	}
	if ((g0 & 0xff_c0) === 0xfe_80) {
		return true; // link-local fe80::/10
	}
	if ((g0 & 0xff_c0) === 0xfe_c0) {
		return true; // deprecated site-local
	}
	if ((g0 & 0xff_00) === 0xff_00) {
		return true; // multicast
	}
	if (g0 === 0x20_01 && g1 === 0x0d_b8) {
		return true; // documentation
	}
	return false;
}

/** True for loopback, private, link-local (incl. the metadata service), ULA, multicast etc. */
export function isBlockedAddress(ip: string): boolean {
	const family = isIP(ip);
	if (family === 4) {
		return isBlockedV4(ip);
	}
	if (family === 6) {
		return isBlockedV6(ip);
	}
	return true;
}

/** Resolves a host name to its addresses (default: the system resolver). */
export type HostResolver = (host: string) => Promise<string[]>;

/**
 * v6 L15: what `fs.pull` may not reach besides private and reserved
 * ranges. The agent fills it with the VM's own addresses and the game
 * network; tests inject a resolver.
 */
export interface PullGuard {
	/** Extra IPv4 CIDRs refused as targets (the game network). */
	blockedCidrs?: readonly string[];
	/**
	 * Replaces the private/reserved address check ({@link isBlockedAddress}).
	 * Test seam only: lets a test reach servers on loopback.
	 */
	isReserved?: (ip: string) => boolean;
	/** Resolver used to vet and pin each hop (default: the system resolver). */
	resolve?: HostResolver;
	/**
	 * This host's own addresses (public IPv4/IPv6, Floating IP). An IPv6
	 * address blocks its whole /64 (Hetzner routes the /64 to the VM).
	 */
	selfAddresses?: () => Promise<readonly (string | null | undefined)[]>;
}

/** A vetted hop: the URL and the address the connection is pinned to. */
export interface VettedTarget {
	address: string;
	family: 4 | 6;
	url: URL;
}

const IPV6_SELF_PREFIX_GROUPS = 4;

const defaultResolve: HostResolver = async (host) =>
	(await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

function inCidr(ip: string, cidr: string): boolean {
	const [base = "", bitsText = "32"] = cidr.split("/");
	const bits = Number(bitsText);
	if (isIP(ip) !== 4 || isIP(base) !== 4 || !(bits >= 0 && bits <= 32)) {
		return false;
	}
	const mask = bits === 0 ? 0 : (0xff_ff_ff_ff << (32 - bits)) >>> 0;
	return (ipv4ToInt(ip) & mask) >>> 0 === (ipv4ToInt(base) & mask) >>> 0;
}

/** The IPv4 inside an IPv4-mapped/compatible IPv6 address, else the input. */
function unmapV4(ip: string): string {
	if (isIP(ip) !== 6) {
		return ip;
	}
	const g = expandV6(ip);
	if (!g) {
		return ip;
	}
	const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = g;
	const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
	if (zeroPrefix && (g5 === 0xff_ff || g5 === 0) && (g6 !== 0 || g7 > 1)) {
		return `${g6 >>> 8}.${g6 & 0xff}.${g7 >>> 8}.${g7 & 0xff}`;
	}
	return ip;
}

/** True when `ip` is one of `self` (IPv4) or inside the /64 of one (IPv6). */
export function isSelfAddress(
	ip: string,
	self: readonly (string | null | undefined)[]
): boolean {
	const target = unmapV4(ip);
	const family = isIP(target);
	return self.some((own) => {
		if (!own) {
			return false;
		}
		const mine = unmapV4(own);
		if (family === 4) {
			return isIP(mine) === 4 && mine === target;
		}
		if (family !== 6 || isIP(mine) !== 6) {
			return false;
		}
		const a = expandV6(target);
		const b = expandV6(mine);
		return (
			a !== null &&
			b !== null &&
			a.slice(0, IPV6_SELF_PREFIX_GROUPS).join(":") ===
				b.slice(0, IPV6_SELF_PREFIX_GROUPS).join(":")
		);
	});
}

function parsePullUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch (error) {
		throw new AgentError("invalid_params", "Invalid URL", { cause: error });
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new AgentError("invalid_params", "Only http(s) URLs can be pulled");
	}
	if (url.username || url.password) {
		throw new AgentError(
			"invalid_params",
			"URLs with credentials are not allowed"
		);
	}
	return url;
}

/**
 * Validate one hop of a server-side download: scheme, no credentials, no
 * local names, and every resolved address public, outside the blocked
 * CIDRs and not this host. Returns the address to pin the connection to,
 * so a second (rebinding) DNS answer is never used.
 */
export async function vetUrl(
	raw: string,
	guard: PullGuard = {}
): Promise<VettedTarget> {
	const url = parsePullUrl(raw);
	const host = url.hostname.replace(BRACKETS, "").toLowerCase();
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".internal")
	) {
		throw new AgentError("invalid_params", "Local addresses are not allowed");
	}
	let addresses: string[];
	if (isIP(host)) {
		addresses = [host];
	} else {
		try {
			addresses = await (guard.resolve ?? defaultResolve)(host);
		} catch (error) {
			throw new AgentError("invalid_params", `Could not resolve host ${host}`, {
				cause: error,
			});
		}
	}
	const reserved = guard.isReserved ?? isBlockedAddress;
	if (
		addresses.length === 0 ||
		addresses.some(
			(ip) =>
				reserved(ip) ||
				(guard.blockedCidrs ?? []).some((cidr) => inCidr(unmapV4(ip), cidr))
		)
	) {
		throw new AgentError(
			"invalid_params",
			"URL resolves to a private or reserved address"
		);
	}
	const self = guard.selfAddresses
		? await guard.selfAddresses().catch(() => [])
		: [];
	if (addresses.some((ip) => isSelfAddress(ip, self))) {
		throw new AgentError(
			"invalid_params",
			"URL resolves to this server's own address"
		);
	}
	const address = addresses[0] ?? "";
	return { address, family: isIP(address) === 6 ? 6 : 4, url };
}

/** Validate a URL for server-side download and return it parsed. */
export async function assertPublicUrl(
	raw: string,
	guard: PullGuard = {}
): Promise<URL> {
	return (await vetUrl(raw, guard)).url;
}

type LookupCallback = (
	error: NodeJS.ErrnoException | null,
	address: string | LookupAddress[],
	family?: number
) => void;

/** A `lookup` that always answers the vetted address (DNS pinning). */
function pinnedLookup(target: VettedTarget) {
	return (
		_hostname: string,
		options: { all?: boolean } | number | undefined,
		callback: LookupCallback
	): void => {
		const all = typeof options === "object" && options?.all === true;
		if (all) {
			callback(null, [{ address: target.address, family: target.family }]);
			return;
		}
		callback(null, target.address, target.family);
	};
}

/**
 * GET one hop, connected to the vetted address. TLS SNI, certificate
 * checks and the Host header keep using the URL's host name.
 */
function requestPinned(
	target: VettedTarget,
	signal: AbortSignal
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const send = target.url.protocol === "https:" ? httpsRequest : httpRequest;
		let response: IncomingMessage | null = null;
		const onAbort = () => {
			const error = new Error("aborted");
			response?.destroy(error);
			request.destroy(error);
		};
		const request = send(
			target.url,
			{
				headers: { "User-Agent": "alchemy-agent" },
				lookup: pinnedLookup(target) as never,
				method: "GET",
			},
			(res) => {
				response = res;
				res.once("close", () => signal.removeEventListener("abort", onAbort));
				resolve(res);
			}
		);
		signal.addEventListener("abort", onAbort, { once: true });
		request.once("error", (error) => {
			if (!response) {
				signal.removeEventListener("abort", onAbort);
			}
			reject(error);
		});
		request.end();
	});
}

/** GET with manual redirects, re-vetting and re-pinning every hop. */
async function fetchFollowingRedirects(
	start: VettedTarget,
	guard: PullGuard,
	signal: AbortSignal
): Promise<IncomingMessage> {
	let target = start;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		const response = await requestPinned(target, signal);
		const status = response.statusCode ?? 0;
		if (status < 300 || status >= 400) {
			return response;
		}
		const { location } = response.headers;
		response.destroy();
		if (!location) {
			throw new AgentError("internal", "Redirect without Location header");
		}
		target = await vetUrl(new URL(location, target.url).toString(), guard);
	}
	throw new AgentError("invalid_params", "Too many redirects");
}

/** Download `rawUrl` to `destAbs` via a temp file + atomic rename. */
export async function pullUrl(
	scope: OwnerScope,
	rawUrl: string,
	destAbs: string,
	guard: PullGuard = {}
): Promise<void> {
	const target = await vetUrl(rawUrl, guard);
	const controller = new AbortController();
	let idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
	const bump = () => {
		clearTimeout(idle);
		idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
	};
	const temp = `${destAbs}.alchemy-tmp-${randomId()}`;
	let response: IncomingMessage | null = null;
	try {
		response = await fetchFollowingRedirects(target, guard, controller.signal);
		const status = response.statusCode ?? 0;
		if (status < 200 || status >= 300) {
			throw new AgentError("internal", `Download failed with HTTP ${status}`);
		}
		const declared = Number(response.headers["content-length"] ?? "0");
		if (declared > MAX_PULL_BYTES) {
			throw new AgentError("too_large", "File is larger than 20 GiB");
		}
		const sink = await createOwnedFile(scope.owner(), temp, 0);
		let total = 0;
		try {
			for await (const chunk of response as AsyncIterable<Buffer>) {
				bump();
				total += chunk.byteLength;
				if (total > MAX_PULL_BYTES) {
					throw new AgentError("too_large", "File is larger than 20 GiB");
				}
				let written = 0;
				while (written < chunk.byteLength) {
					const { bytesWritten } = await sink.write(
						chunk,
						written,
						chunk.byteLength - written
					);
					written += bytesWritten;
				}
			}
		} finally {
			await sink.close();
		}
		await scope.runOps([{ from: temp, op: "rename", to: destAbs }]);
	} catch (error) {
		if (controller.signal.aborted) {
			throw new AgentError("timeout", "Download stalled", { cause: error });
		}
		throw error;
	} finally {
		clearTimeout(idle);
		response?.destroy();
		await scope.runOps([{ op: "remove", path: temp }]).catch(() => undefined);
	}
}
