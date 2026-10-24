import type { GameId } from "@alchemy/shared/games";
import {
	PLAYER_ACTIONS,
	type Player,
	type PlayerAction,
	type PlayerActionInput,
} from "@alchemy/shared/players";

/** Players tab helpers (F3). */

export const PLAYER_ACTION_LABELS: Record<PlayerAction, string> = {
	ban: "Ban",
	deop: "Remove operator",
	kick: "Kick",
	op: "Make operator",
	pardon: "Unban",
	whitelist_add: "Add to whitelist",
	whitelist_remove: "Remove from whitelist",
};

/** Actions that disconnect the player and ask for a reason first. */
export const DESTRUCTIVE_ACTIONS: ReadonlySet<PlayerAction> = new Set([
	"kick",
	"ban",
]);

/** Actions offered on an online player's row (pardon makes no sense there). */
export function rowActions(gameId: GameId): PlayerAction[] {
	return PLAYER_ACTIONS[gameId].filter((action) => action !== "pardon");
}

/** Actions offered by the "add by name" form (Minecraft only). */
export function nameFormActions(gameId: GameId): PlayerAction[] {
	if (gameId !== "minecraft-java" && gameId !== "minecraft-bedrock") {
		return [];
	}
	const allowed: PlayerAction[] = ["whitelist_add", "op", "ban", "pardon"];
	return allowed.filter((action) => PLAYER_ACTIONS[gameId].includes(action));
}

const MC_AVATAR_BASE = "https://mc-heads.net/avatar";

/** Avatar URL for Minecraft Java players (by UUID when known); null otherwise. */
export function avatarUrl(
	gameId: GameId,
	player: Pick<Player, "name" | "uuid">
): string | null {
	if (gameId !== "minecraft-java") {
		return null;
	}
	const id = player.uuid ?? player.name;
	return `${MC_AVATAR_BASE}/${encodeURIComponent(id)}/24`;
}

/** Build the API input for an action on an online player. */
export function actionInput(
	gameId: GameId,
	action: PlayerAction,
	player: Pick<Player, "name" | "steamId" | "userId">,
	reason?: string
): PlayerActionInput {
	const trimmed = reason?.trim() || undefined;
	if (gameId === "tf2" || gameId === "cs2") {
		return {
			action,
			name: player.name,
			reason: trimmed,
			steamId: player.steamId ?? undefined,
			userId: player.userId ?? undefined,
		};
	}
	return { action, name: player.name, reason: trimmed };
}

const STEAM_ID = /^(STEAM_[0-5]:[01]:\d{1,10}|\[U:1:\d{1,10}\])$/;

/**
 * The action that undoes membership of a list entry (ops → deop, whitelist
 * → remove, bans → pardon), or null when the list is read-only here.
 */
export function inverseListAction(
	gameId: GameId,
	listKey: string
): PlayerAction | null {
	switch (listKey) {
		case "ops":
			return "deop";
		case "whitelist":
		case "allowlist":
			return "whitelist_remove";
		case "banned":
			return PLAYER_ACTIONS[gameId].includes("pardon") ? "pardon" : null;
		default:
			return null;
	}
}

/** API input for the inverse action of a list entry, or null if not possible. */
export function listEntryInput(
	gameId: GameId,
	listKey: string,
	entry: { name: string; uuid: string | null }
): PlayerActionInput | null {
	const action = inverseListAction(gameId, listKey);
	if (!action) {
		return null;
	}
	if (gameId === "tf2" || gameId === "cs2") {
		const steamId = [entry.uuid, entry.name].find((value): value is string =>
			Boolean(value && STEAM_ID.test(value))
		);
		return steamId ? { action, steamId } : null;
	}
	return { action, name: entry.name };
}

/** "1:05:09" style duration for A2S connected time. */
export function formatConnected(seconds: number | null): string {
	if (seconds === null || !Number.isFinite(seconds)) {
		return "—";
	}
	const total = Math.max(0, Math.floor(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}
