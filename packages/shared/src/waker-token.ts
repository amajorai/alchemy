import { createHmac } from "node:crypto";

/**
 * Per-waker credential: HMAC-SHA256 of the waker's identity under the
 * master WAKER_TOKEN, base64url (43 chars). The Platform stack hands each
 * waker VM only its own derived token (never the master), and the control
 * plane recomputes it from the `x-waker-location` / `x-waker-server-id`
 * headers, so a compromised waker cannot claim another location or Hetzner
 * server id.
 *
 * Server-only (uses `node:crypto`); kept out of `waker.ts` so browser
 * bundles that import the waker contract stay free of Node built-ins.
 */
export function wakerNodeToken(
	master: string,
	location: string,
	serverId: string | number
): string {
	return createHmac("sha256", master)
		.update(`waker:v1|${location}|${serverId}`)
		.digest("base64url");
}
