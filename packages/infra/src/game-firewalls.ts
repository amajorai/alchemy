/**
 * v5 B4: the shared per-game Firewalls of the CustomerBase stack
 * (./customer-base.ts). Hetzner allows 50 Firewalls per project; one per
 * game server capped the platform at ~45 customers. CustomerBase declares
 * one Firewall per catalog game instead, and every game server stage
 * references its game's Firewall by id (`GS_FIREWALL_ID`).
 *
 * The provisioner finds the ids by label ({@link fetchGameFirewallIds},
 * customer-project token) or from `GS_GAME_FIREWALL_IDS`
 * (`minecraft-java=123,cs2=456`, {@link parseGameFirewallIdsEnv}). Pure
 * apart from the injectable fetch; import via `@alchemy/infra/game-firewalls`.
 */
import type { GameId } from "@alchemy/shared/games";
import { GameIdSchema } from "@alchemy/shared/games";

import type { HetznerClientOptions } from "./hetzner-api";
import { hetznerList, labelSelector } from "./hetzner-api";

export const LABEL_PREFIX = "alchemy-game-cloud";
export const GAME_FIREWALL_ROLE = "game-firewall";
/** Operator override of the label lookup: `<gameId>=<firewall id>,…`. */
export const GAME_FIREWALL_IDS_ENV = "GS_GAME_FIREWALL_IDS";

const FIREWALL_ID = /^[1-9]\d{0,11}$/;
const LIST_SEPARATOR = /[,\n]/;

export type GameFirewallIds = Partial<Record<GameId, string>>;

/** Labels of a game's shared Firewall. */
export const gameFirewallLabels = (gameId: GameId): Record<string, string> => ({
	[`${LABEL_PREFIX}/game`]: gameId,
	[`${LABEL_PREFIX}/role`]: GAME_FIREWALL_ROLE,
});

/** Logical id of a game's Firewall inside the CustomerBase stack. */
export const gameFirewallResourceId = (gameId: GameId): string =>
	`GameFirewall-${gameId}`;

/** Parse `GS_GAME_FIREWALL_IDS`; throws on unknown games or bad ids. */
export const parseGameFirewallIdsEnv = (
	value: string | undefined
): GameFirewallIds => {
	const ids: GameFirewallIds = {};
	for (const item of (value ?? "").split(LIST_SEPARATOR)) {
		const trimmed = item.trim();
		if (trimmed === "") {
			continue;
		}
		const [game, id] = trimmed.split("=", 2).map((part) => part.trim());
		const gameId = GameIdSchema.safeParse(game);
		if (!gameId.success) {
			throw new Error(
				`${GAME_FIREWALL_IDS_ENV}: unknown game "${game ?? ""}" in "${trimmed}"`
			);
		}
		if (!(id && FIREWALL_ID.test(id))) {
			throw new Error(
				`${GAME_FIREWALL_IDS_ENV}: "${trimmed}" needs a numeric Hetzner firewall id`
			);
		}
		ids[gameId.data] = id;
	}
	return ids;
};

/** Render ids as `GS_GAME_FIREWALL_IDS` (sorted by game id). */
export const formatGameFirewallIdsEnv = (ids: GameFirewallIds): string =>
	Object.entries(ids)
		.filter((entry): entry is [string, string] => Boolean(entry[1]))
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([game, id]) => `${game}=${id}`)
		.join(",");

interface ApiFirewall {
	applied_to?: Array<{ server?: { id?: number } | null; type?: string }>;
	id: number;
	labels?: Record<string, string>;
}

/** Every shared game Firewall in the token's project (label lookup), by game. */
const listGameFirewalls = async (
	options: HetznerClientOptions
): Promise<Map<GameId, ApiFirewall[]>> => {
	const firewalls = await hetznerList<ApiFirewall>(
		"/firewalls",
		"firewalls",
		options,
		{
			label_selector: labelSelector({
				[`${LABEL_PREFIX}/role`]: GAME_FIREWALL_ROLE,
			}),
		}
	);
	const byGame = new Map<GameId, ApiFirewall[]>();
	for (const firewall of firewalls) {
		const game = GameIdSchema.safeParse(
			firewall.labels?.[`${LABEL_PREFIX}/game`]
		);
		if (!game.success || typeof firewall.id !== "number") {
			continue;
		}
		byGame.set(game.data, [...(byGame.get(game.data) ?? []), firewall]);
	}
	return byGame;
};

/**
 * Ids of the shared game Firewalls in the token's project, by game (label
 * lookup). A game without a Firewall is absent: its servers keep their own
 * per-server Firewall until CustomerBase is deployed. Two Firewalls for one
 * game (a half-finished migration) resolve to the lowest id, so every
 * caller agrees.
 */
export async function fetchGameFirewallIds(
	options: HetznerClientOptions
): Promise<GameFirewallIds> {
	const result: GameFirewallIds = {};
	for (const [game, firewalls] of await listGameFirewalls(options)) {
		const lowest = Math.min(...firewalls.map((firewall) => firewall.id));
		result[game] = String(lowest);
	}
	return result;
}

/** Server ids a Firewall is applied to directly (`type=server`). */
export const appliedServerIds = (firewall: {
	readonly applied_to?: ApiFirewall["applied_to"];
}): number[] =>
	(firewall.applied_to ?? [])
		.filter((item) => item.type === "server")
		.map((item) => item.server?.id)
		.filter((id): id is number => typeof id === "number");

/**
 * Servers each game's shared Firewall is applied to right now, by game
 * (sorted, unique). Game server stages attach the Firewall from their side
 * (`Server.firewalls`), so CustomerBase passes these as the Firewall's
 * `applyTo`: alchemy's Firewall reconcile detaches every server that is not
 * in `applyTo`, which would strip the Firewall from all customer servers on
 * every CustomerBase deploy.
 */
export async function fetchGameFirewallAttachments(
	options: HetznerClientOptions
): Promise<Partial<Record<GameId, number[]>>> {
	const result: Partial<Record<GameId, number[]>> = {};
	for (const [game, firewalls] of await listGameFirewalls(options)) {
		const ids = new Set(firewalls.flatMap(appliedServerIds));
		result[game] = [...ids].sort((a, b) => a - b);
	}
	return result;
}
