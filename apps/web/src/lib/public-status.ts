import type {
	PublicServerState,
	PublicServerStatusDto,
} from "@alchemy/shared/public-status";
import { PUBLIC_STATUS_CACHE_SECONDS } from "@alchemy/shared/public-status";
import { headers } from "next/headers";

import type { CatalogResponse } from "@/lib/api";
import { SERVER_URL } from "@/lib/api";
import { READY_IN } from "@/lib/copy";
import { proxyHeaders, visitorIp } from "@/lib/public-status-proxy";

/** Public status page helpers (v4 F12), safe to use in server components. */

export const STATE_LABELS: Record<PublicServerState, string> = {
	offline: "Offline",
	online: "Online",
	sleeping: "Sleeping",
	starting: "Starting",
	waking: "Waking up",
};

/** States that change soon, so the page refreshes itself. */
export function isTransitionalState(state: PublicServerState): boolean {
	return state === "starting" || state === "waking";
}

export function stateDescription(status: PublicServerStatusDto): string {
	switch (status.state) {
		case "online":
			return status.players
				? `${status.players.online} of ${status.players.max} players online`
				: "Up and running";
		case "sleeping":
			return status.wake.available
				? "Asleep to save energy. Wake it up below or just join."
				: "Asleep to save energy. It wakes when a player joins.";
		case "starting":
		case "waking":
			return `Getting ready. This takes ${READY_IN}.`;
		default:
			return "Not running right now.";
	}
}

export type PublicStatusResult =
	| { kind: "ok"; status: PublicServerStatusDto }
	| { kind: "not_found" }
	| { kind: "unavailable" };

/**
 * Forwarding headers for the visitor, only when PUBLIC_STATUS_PROXY_SECRET is
 * set (reading request headers makes the page dynamic, so it stays static
 * otherwise).
 */
async function visitorHeaders(): Promise<Record<string, string>> {
	const secret = process.env.PUBLIC_STATUS_PROXY_SECRET;
	if (!secret) {
		return {};
	}
	return proxyHeaders(secret, visitorIp(await headers()));
}

/** Server-side fetch, cached for PUBLIC_STATUS_CACHE_SECONDS. */
export async function fetchPublicStatus(
	label: string
): Promise<PublicStatusResult> {
	try {
		const res = await fetch(
			`${SERVER_URL}/api/public/servers/${encodeURIComponent(label)}`,
			{
				headers: await visitorHeaders(),
				next: { revalidate: PUBLIC_STATUS_CACHE_SECONDS },
			}
		);
		if (res.status === 404) {
			return { kind: "not_found" };
		}
		if (!res.ok) {
			return { kind: "unavailable" };
		}
		return { kind: "ok", status: (await res.json()) as PublicServerStatusDto };
	} catch {
		return { kind: "unavailable" };
	}
}

const CATALOG_REVALIDATE_SECONDS = 300;

/** Turnstile site key from the catalog (null when not configured or unreachable). */
export async function fetchTurnstileSiteKey(): Promise<string | null> {
	try {
		const res = await fetch(`${SERVER_URL}/api/catalog`, {
			next: { revalidate: CATALOG_REVALIDATE_SECONDS },
		});
		if (!res.ok) {
			return null;
		}
		const catalog = (await res.json()) as Partial<CatalogResponse>;
		return catalog.features?.turnstileSiteKey ?? null;
	} catch {
		return null;
	}
}
