import { isIP } from "node:net";
import { createLogger } from "./log";

const log = createLogger("metadata");
const TIMEOUT_MS = 1500;
const IPV6_ADDRESS = /address:\s*([0-9a-fA-F:]+)\/\d+/g;

export interface PublicIps {
	ipv4: string | null;
	ipv6: string | null;
}

async function fetchText(url: string): Promise<string | null> {
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok) {
			return null;
		}
		return (await response.text()).trim();
	} catch {
		return null;
	}
}

let cached: PublicIps | null = null;

/** Discover the VM's public IPs from the Hetzner metadata service (null when unavailable). */
export async function discoverPublicIps(
	baseUrl: string | null
): Promise<PublicIps> {
	if (!baseUrl) {
		return { ipv4: null, ipv6: null };
	}
	if (cached) {
		return cached;
	}
	const [v4, full] = await Promise.all([
		fetchText(`${baseUrl}/public-ipv4`),
		fetchText(baseUrl),
	]);
	const ipv4 = v4 && isIP(v4) === 4 ? v4 : null;
	let ipv6: string | null = null;
	if (full) {
		for (const match of full.matchAll(IPV6_ADDRESS)) {
			const candidate = match[1] ?? "";
			if (
				isIP(candidate) === 6 &&
				!candidate.toLowerCase().startsWith("fe80")
			) {
				ipv6 = candidate;
				break;
			}
		}
	}
	const result = { ipv4, ipv6 };
	if (ipv4 || ipv6) {
		cached = result;
		log.info("public addresses", result);
	}
	return result;
}
