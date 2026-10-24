import { GAME_LIST } from "@alchemy/shared/games";

/**
 * Shared customer copy (v4 U9): one setup-time phrase, game lists built
 * from the catalog, and no provider jargon.
 */

/** How long a deploy or wake takes, as shown everywhere in the product. */
export const READY_IN = "about a minute";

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
