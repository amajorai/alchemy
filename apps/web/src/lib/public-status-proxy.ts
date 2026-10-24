/**
 * Visitor IP forwarding for the public status page. The /s/[label] page
 * fetches the API from the Next.js server, so without this the API's per-IP
 * limiter sees one client (the web host) for every visitor. The API trusts
 * CLIENT_IP_HEADER only when PROXY_SECRET_HEADER matches its own
 * PUBLIC_STATUS_PROXY_SECRET.
 */

export const CLIENT_IP_HEADER = "x-alchemy-client-ip";
export const PROXY_SECRET_HEADER = "x-alchemy-proxy-secret";

/** Longest textual IPv6 address with an embedded IPv4 tail. */
const MAX_IP_LENGTH = 45;
const IP_CHARS = /^[0-9a-fA-F.:]+$/;

function cleanIp(value: string | null | undefined): string | null {
	const ip = value?.trim();
	if (!ip || ip.length > MAX_IP_LENGTH || !IP_CHARS.test(ip)) {
		return null;
	}
	return ip;
}

interface HeaderReader {
	get: (name: string) => string | null;
}

/**
 * The visitor IP as seen by the web tier: the last X-Forwarded-For entry
 * (appended by the proxy in front of Next, so not client controlled), else
 * X-Real-IP.
 */
export function visitorIp(headers: HeaderReader): string | null {
	const forwarded = headers.get("x-forwarded-for");
	if (forwarded) {
		const last = forwarded.split(",").at(-1);
		const ip = cleanIp(last);
		if (ip) {
			return ip;
		}
	}
	return cleanIp(headers.get("x-real-ip"));
}

/** Headers to add to the API request; empty when the secret or IP is missing. */
export function proxyHeaders(
	secret: string | undefined,
	ip: string | null
): Record<string, string> {
	if (!(secret && ip)) {
		return {};
	}
	return { [CLIENT_IP_HEADER]: ip, [PROXY_SECRET_HEADER]: secret };
}
