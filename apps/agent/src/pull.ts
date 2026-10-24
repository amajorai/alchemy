import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AgentError } from "./errors";
import { createOwnedFile, type OwnerScope } from "./owned";
import { randomId } from "./util";

export const MAX_PULL_BYTES = 20 * 1024 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 60_000;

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

/** Validate a URL for server-side download and return it parsed. */
export async function assertPublicUrl(raw: string): Promise<URL> {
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
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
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
			addresses = (await lookup(host, { all: true, verbatim: true })).map(
				(a) => a.address
			);
		} catch (error) {
			throw new AgentError("invalid_params", `Could not resolve host ${host}`, {
				cause: error,
			});
		}
	}
	if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
		throw new AgentError(
			"invalid_params",
			"URL resolves to a private or reserved address"
		);
	}
	return url;
}

/** GET with manual redirects, re-validating every hop against the address guard. */
async function fetchFollowingRedirects(
	start: URL,
	signal: AbortSignal
): Promise<Response> {
	let url = start;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		const response = await fetch(url, {
			headers: { "User-Agent": "alchemy-agent" },
			redirect: "manual",
			signal,
		});
		if (response.status < 300 || response.status >= 400) {
			return response;
		}
		const location = response.headers.get("location");
		await response.body?.cancel();
		if (!location) {
			throw new AgentError("internal", "Redirect without Location header");
		}
		url = await assertPublicUrl(new URL(location, url).toString());
	}
	throw new AgentError("invalid_params", "Too many redirects");
}

/** Download `rawUrl` to `destAbs` via a temp file + atomic rename. */
export async function pullUrl(
	scope: OwnerScope,
	rawUrl: string,
	destAbs: string
): Promise<void> {
	const url = await assertPublicUrl(rawUrl);
	const controller = new AbortController();
	let idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
	const bump = () => {
		clearTimeout(idle);
		idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
	};
	const temp = `${destAbs}.alchemy-tmp-${randomId()}`;
	try {
		const response = await fetchFollowingRedirects(url, controller.signal);
		if (!response.ok) {
			await response.body?.cancel();
			throw new AgentError(
				"internal",
				`Download failed with HTTP ${response.status}`
			);
		}
		const declared = Number(response.headers.get("content-length") ?? "0");
		if (declared > MAX_PULL_BYTES) {
			await response.body?.cancel();
			throw new AgentError("too_large", "File is larger than 20 GiB");
		}
		const sink = await createOwnedFile(scope.owner(), temp, 0);
		let total = 0;
		try {
			if (response.body) {
				for await (const chunk of response.body) {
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
		await scope.runOps([{ op: "remove", path: temp }]).catch(() => undefined);
	}
}
