import {
	fetchGameFirewallIds,
	type GameFirewallIds,
	parseGameFirewallIdsEnv,
} from "@alchemy/infra/game-firewalls";
import type { GameId } from "@alchemy/shared/games";

import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("game-firewalls");

/** Label lookups are cached this long (CustomerBase changes rarely). */
export const GAME_FIREWALL_CACHE_MS = 10 * 60_000;

/**
 * v5 B4: the shared per-game Firewall ids of the CustomerBase stack, from
 * `GS_GAME_FIREWALL_IDS` when set (an invalid value fails the boot) or by
 * label with the customer-project token (cached; a failed lookup keeps
 * the last good ids, and without any it throws so the job is retried).
 */
export class GameFirewallResolver {
	private readonly fixed: GameFirewallIds | null;
	private readonly lookup: (() => Promise<GameFirewallIds>) | null;
	private readonly now: () => number;
	private cached: { at: number; ids: GameFirewallIds } | null = null;

	constructor(options: {
		/** Raw `GS_GAME_FIREWALL_IDS`; null = label lookup. */
		configured: string | null;
		lookup?: (() => Promise<GameFirewallIds>) | null;
		now?: () => number;
	}) {
		this.fixed =
			options.configured === null
				? null
				: parseGameFirewallIdsEnv(options.configured);
		this.lookup = options.lookup ?? null;
		this.now = options.now ?? Date.now;
	}

	/** Resolver with the Hetzner label lookup for `token`. */
	static forToken(
		configured: string | null,
		token: string | null
	): GameFirewallResolver {
		return new GameFirewallResolver({
			configured,
			lookup: token ? () => fetchGameFirewallIds({ token }) : null,
		});
	}

	async idFor(gameId: string): Promise<string | null> {
		const ids = await this.ids();
		return ids[gameId as GameId] ?? null;
	}

	private async ids(): Promise<GameFirewallIds> {
		if (this.fixed) {
			return this.fixed;
		}
		if (!this.lookup) {
			return {};
		}
		if (this.cached && this.now() - this.cached.at < GAME_FIREWALL_CACHE_MS) {
			return this.cached.ids;
		}
		try {
			const ids = await this.lookup();
			this.cached = { at: this.now(), ids };
			return ids;
		} catch (error) {
			log.warn("shared game firewall lookup failed", {
				error: errorMessage(error),
				stale: this.cached !== null,
			});
			if (this.cached) {
				return this.cached.ids;
			}
			// "Lookup failed" is not "no shared Firewall": falling back to a
			// per-server Firewall would detach migrated servers from the shared
			// one and use up the account's Firewalls. The job retries instead.
			throw new Error(
				`Hetzner shared game Firewall lookup failed: ${errorMessage(error)}`
			);
		}
	}
}
