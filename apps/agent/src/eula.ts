import { type GameEula, getGame } from "@alchemy/shared/games";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";
import { expandEnv } from "./runtime/env";

/**
 * v5 B7 defence in depth. The control plane only adds `EULA=TRUE` to a
 * Minecraft runtime config once the customer accepted the EULA, and refuses
 * to start a server that has not. If a container still exits because the
 * EULA is unset, the agent reports this status instead of a crash loop.
 */
export const EULA_NOT_ACCEPTED_REASON = "Minecraft EULA not accepted";

/**
 * Console lines of the itzg Minecraft images and the vanilla server when the
 * EULA is not accepted, e.g. "Please accept the Minecraft EULA at …",
 * "You need to agree to the EULA in order to run the server" or
 * "Must accept the Minecraft EULA by setting EULA=TRUE".
 */
const EULA_REFUSAL_LINE =
	/\b(?:accept|agree)\b.{0,40}\beula\b|\beula\b.{0,40}\b(?:not accepted|must be accepted)\b/i;

/** The EULA of the config's catalog game, or null for games without one. */
export function runtimeEula(config: GameRuntimeConfig): GameEula | null {
	return getGame(config.gameId)?.eula ?? null;
}

/** Whether the config carries the env that accepts `eula` (case-insensitive, like the images). */
export function eulaAcceptedInEnv(
	config: GameRuntimeConfig,
	eula: GameEula
): boolean {
	const value = expandEnv(config)[eula.envKey];
	return value?.trim().toUpperCase() === eula.envValue.toUpperCase();
}

/** Whether a console line is the game refusing to run without the EULA. */
export function isEulaRefusalLine(line: string): boolean {
	return EULA_REFUSAL_LINE.test(line);
}

/**
 * Whether an unexpected exit was caused by the EULA being unset: the game
 * has an EULA, the config does not accept it, and the game either said so or
 * never got as far as running.
 */
export function exitedForEula(
	config: GameRuntimeConfig | null,
	run: { reachedRunning: boolean; sawRefusal: boolean }
): boolean {
	if (!config) {
		return false;
	}
	const eula = runtimeEula(config);
	if (!eula || eulaAcceptedInEnv(config, eula)) {
		return false;
	}
	return run.sawRefusal || !run.reachedRunning;
}

/** The console hint shown after an EULA exit. */
export function eulaConsoleHint(config: GameRuntimeConfig): string {
	const url = runtimeEula(config)?.url ?? "https://aka.ms/MinecraftEULA";
	return `${EULA_NOT_ACCEPTED_REASON}. Accept the EULA (${url}) in the panel, then start the server again.`;
}
