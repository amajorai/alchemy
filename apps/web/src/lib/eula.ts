import type { GameServerDto } from "@alchemy/shared/api";
import {
	type GameDefinition,
	type GameEula,
	GameEulaSchema,
	MINECRAFT_EULA,
} from "@alchemy/shared/games";
import { z } from "zod";

import { ApiRequestError } from "@/lib/api";

/**
 * Minecraft EULA acceptance (v5 B7): creating a server of a game with an
 * `eula` needs `acceptEula: true`; existing servers whose EULA is not
 * accepted yet (`dto.eula.required`) are prompted in the panel before the
 * next start, restart, redeploy or reinstall.
 */

/** The EULA a game requires, or null. */
export function gameEula(game: GameDefinition | undefined): GameEula | null {
	return game?.eula ?? null;
}

/** Whether the panel must ask for acceptance before the next (re)start. */
export function eulaPromptNeeded(
	server: Pick<GameServerDto, "eula" | "status">
): boolean {
	return (
		server.eula?.required === true &&
		server.status !== "deleting" &&
		server.status !== "deleted"
	);
}

/** Link of the EULA shown in a prompt (the DTO's, or the Minecraft one). */
export function eulaUrl(server: Pick<GameServerDto, "eula">): string {
	return server.eula?.url ?? MINECRAFT_EULA.url;
}

const EulaErrorDetailsSchema = z.object({ eula: GameEulaSchema });

/**
 * The EULA from a 400/409 `eula_required` refusal, or null for any other
 * error. Without details the Minecraft EULA is assumed (the only one).
 */
export function eulaRequiredError(error: unknown): GameEula | null {
	if (!(error instanceof ApiRequestError) || error.code !== "eula_required") {
		return null;
	}
	const parsed = EulaErrorDetailsSchema.safeParse(error.details);
	return parsed.success ? parsed.data.eula : MINECRAFT_EULA;
}
