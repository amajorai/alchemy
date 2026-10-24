import { GAME_LIST, type GameDefinition } from "@alchemy/shared/games";
import {
	formatCents,
	USAGE_MINIMUM_MONTHLY_CENTS,
} from "@alchemy/shared/plans";

/**
 * Shared customer copy (v4 U9): one setup-time phrase, game lists built
 * from the catalog, and no provider jargon.
 */

/**
 * How long a wake takes, as shown everywhere in the product (v5 H10: no
 * "under a minute" promise; a wake re-creates the VM and starts the game).
 */
export const READY_IN = "a few minutes";

/** Longest first boot of any game, for game-agnostic copy. */
export const MAX_FIRST_BOOT_MINUTES = Math.max(
	...GAME_LIST.map((game) => game.firstBootMinutes ?? 0)
);

/**
 * First-boot time of a game (v5 H10): create → joinable, image pull and
 * game download included ("up to 6 minutes"). Falls back to {@link READY_IN}.
 */
export function firstBootText(
	game: Pick<GameDefinition, "firstBootMinutes"> | undefined
): string {
	const minutes = game?.firstBootMinutes;
	if (!minutes) {
		return READY_IN;
	}
	return `up to ${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** Usage billing rounding (v5 H3): Hetzner bills each VM per started hour. */
export const BILLED_PER_STARTED_HOUR =
	"Billed per started hour: each wake counts at least one full running hour.";

/** Usage billing minimum (v5 user decision), shown on every usage surface. */
export const USAGE_MINIMUM_NOTE = `${formatCents(USAGE_MINIMUM_MONTHLY_CENTS)} monthly minimum: if a month's usage comes to less, the difference is charged.`;

/** Compact form of {@link USAGE_MINIMUM_NOTE} for tight spaces ("$3.00/mo min"). */
export const USAGE_MINIMUM_SHORT = `${formatCents(USAGE_MINIMUM_MONTHLY_CENTS)}/mo min`;

/** "Minecraft: Java Edition, Minecraft: Bedrock Edition, Counter-Strike 2 and Team Fortress 2". */
export function gameNamesSentence(
	games: readonly { name: string }[] = GAME_LIST
): string {
	const names = games.map((game) => game.name);
	if (names.length <= 1) {
		return names.join("");
	}
	return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Short names ("Minecraft Java, Bedrock, CS2 and TF2") for tight spaces. */
export function shortGameNamesSentence(
	games: readonly { shortName: string }[] = GAME_LIST
): string {
	return gameNamesSentence(games.map((game) => ({ name: game.shortName })));
}
