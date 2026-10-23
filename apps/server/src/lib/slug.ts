import { randomBytes } from "node:crypto";

import type { GameId } from "@alchemy/shared/games";

const SLUG_PREFIX: Record<GameId, string> = {
	cs2: "cs2",
	"minecraft-bedrock": "mcbe",
	"minecraft-java": "mc",
	tf2: "tf2",
};

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** DNS-safe unique-ish slug, e.g. "mc-k3j9x2a1" (matches `^[a-z0-9-]{3,40}$`). */
export function generateSlug(gameId: GameId, length = 8): string {
	const bytes = randomBytes(length);
	let suffix = "";
	for (const byte of bytes) {
		suffix += ALPHABET[byte % ALPHABET.length];
	}
	return `${SLUG_PREFIX[gameId]}-${suffix}`;
}
