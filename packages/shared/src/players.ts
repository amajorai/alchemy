import { z } from "zod";

import type { GameId } from "./games";

/**
 * Players (F3). The agent produces a {@link PlayersSnapshot} for the
 * `players.list` RPC (and pushes `players` events when the list changes):
 *
 * - minecraft-java: `list` via RCON (docker: `docker exec <c> rcon-cli list`,
 *   process runtime: console `list` + capture of the reply line) —
 *   Server List Ping's `players.sample` is capped/hidden by many servers.
 * - minecraft-bedrock: console `list` (reply spans two lines).
 * - tf2 / cs2: A2S_PLAYER (with S2C_CHALLENGE, multi-packet), enriched with
 *   `userId` / `steamId` parsed from console `status` when available.
 *
 * Every player action is executed through the existing `console.command`
 * RPC with the command(s) built by {@link playerActionCommands}.
 */

/** Max players in one {@link PlayersSnapshotSchema} (v3 H10 tunnel bound). */
export const PLAYERS_MAX = 500;
/** Player names longer than this are truncated (display only; actions validate names strictly). */
export const PLAYER_NAME_MAX_CHARS = 64;

const PlayerNameSchema = z
	.string()
	.transform((value) =>
		value.length > PLAYER_NAME_MAX_CHARS
			? value.slice(0, PLAYER_NAME_MAX_CHARS)
			: value
	);

export const PlayerSchema = z.object({
	/** Seconds connected (A2S only). */
	durationSeconds: z.number().nullable(),
	name: PlayerNameSchema,
	/** Ping in ms when the source reports it (Source `status`). */
	pingMs: z.number().nullable(),
	/** Score (A2S only). */
	score: z.number().nullable(),
	/** Source: SteamID ("[U:1:123]" or "STEAM_1:0:…") from console `status`. */
	steamId: z.string().max(64).nullable(),
	/** Source: numeric userid from console `status` (for kickid/banid). */
	userId: z.number().int().nullable(),
	/** Minecraft Java: UUID when known (from `list uuids`). */
	uuid: z.string().max(64).nullable(),
});
export type Player = z.infer<typeof PlayerSchema>;

export const PlayersSourceSchema = z.enum(["rcon", "console", "a2s", "none"]);
export type PlayersSource = z.infer<typeof PlayersSourceSchema>;

export const PlayersSnapshotSchema = z.object({
	fetchedAt: z.number(),
	max: z.number().int(),
	online: z.number().int(),
	players: z.array(PlayerSchema).max(PLAYERS_MAX),
	source: PlayersSourceSchema,
	/** False when the game is not running or the game has no player query. */
	supported: z.boolean(),
});
export type PlayersSnapshot = z.infer<typeof PlayersSnapshotSchema>;

export const PlayerActionSchema = z.enum([
	"kick",
	"ban",
	"pardon",
	"op",
	"deop",
	"whitelist_add",
	"whitelist_remove",
]);
export type PlayerAction = z.infer<typeof PlayerActionSchema>;

/** Actions offered per game (order = UI order). */
export const PLAYER_ACTIONS: Record<GameId, readonly PlayerAction[]> = {
	cs2: ["kick", "ban", "pardon"],
	"minecraft-bedrock": [
		"kick",
		"op",
		"deop",
		"whitelist_add",
		"whitelist_remove",
	],
	"minecraft-java": [
		"kick",
		"ban",
		"pardon",
		"op",
		"deop",
		"whitelist_add",
		"whitelist_remove",
	],
	tf2: ["kick", "ban", "pardon"],
};

/** Read-only list files shown in the Players tab (paths relative to the data root). */
export const PLAYER_LIST_FILES: Record<
	GameId,
	readonly { key: string; label: string; path: string }[]
> = {
	cs2: [
		{
			key: "banned",
			label: "Banned users",
			path: "game/csgo/cfg/banned_user.cfg",
		},
	],
	"minecraft-bedrock": [
		{ key: "allowlist", label: "Allowlist", path: "allowlist.json" },
		{ key: "permissions", label: "Permissions", path: "permissions.json" },
	],
	"minecraft-java": [
		{ key: "ops", label: "Operators", path: "ops.json" },
		{ key: "whitelist", label: "Whitelist", path: "whitelist.json" },
		{ key: "banned", label: "Banned players", path: "banned-players.json" },
		{ key: "banned-ips", label: "Banned IPs", path: "banned-ips.json" },
	],
	tf2: [
		{ key: "banned", label: "Banned users", path: "tf/cfg/banned_user.cfg" },
	],
};

/** Control characters and double quotes (would break quoting / inject commands). */
const CONTROL_CHARS = /[\p{Cc}"]/gu;

const ReasonSchema = z
	.string()
	.trim()
	.max(200)
	.transform((value) => value.replace(CONTROL_CHARS, " "));

export const PlayerActionInputSchema = z
	.object({
		action: PlayerActionSchema,
		/** Minecraft: player name. Source: used for `kick` when no userId. */
		name: z.string().trim().min(1).max(64).optional(),
		/** Ban/kick message (Minecraft kick/ban, Source kickid). */
		reason: ReasonSchema.optional(),
		/** Source ban/pardon target. */
		steamId: z.string().trim().max(64).optional(),
		/** Source kick/ban target. */
		userId: z.number().int().min(0).optional(),
	})
	.refine(
		(input) => input.name || input.steamId || input.userId !== undefined,
		{
			message: "A player name, userId or steamId is required",
		}
	);
export type PlayerActionInput = z.input<typeof PlayerActionInputSchema>;

/** Minecraft Java names (online mode: 3-16 [A-Za-z0-9_]; offline allows a little more). */
const JAVA_NAME = /^[A-Za-z0-9_.-]{1,32}$/;
/** Bedrock gamertags may contain spaces. */
const BEDROCK_NAME = /^[A-Za-z0-9_ .-]{1,32}$/;
/** SteamID2 (STEAM_X:Y:Z) or SteamID3 ([U:1:Z]). */
const STEAM_ID = /^(STEAM_[0-5]:[01]:\d{1,10}|\[U:1:\d{1,10}\])$/;

export class PlayerActionError extends Error {
	readonly code = "invalid_params";
}

function requireName(name: string | undefined, pattern: RegExp): string {
	if (!(name && pattern.test(name))) {
		throw new PlayerActionError("Invalid player name");
	}
	return name;
}

function withReason(command: string, reason: string | undefined): string {
	return reason ? `${command} ${reason}` : command;
}

function javaCommands(
	action: PlayerAction,
	input: PlayerActionInput
): string[] {
	const name = requireName(input.name, JAVA_NAME);
	switch (action) {
		case "kick":
			return [withReason(`kick ${name}`, input.reason)];
		case "ban":
			return [withReason(`ban ${name}`, input.reason)];
		case "pardon":
			return [`pardon ${name}`];
		case "op":
			return [`op ${name}`];
		case "deop":
			return [`deop ${name}`];
		case "whitelist_add":
			return [`whitelist add ${name}`];
		case "whitelist_remove":
			return [`whitelist remove ${name}`];
		default:
			throw new PlayerActionError(`Unsupported action ${String(action)}`);
	}
}

function bedrockCommands(
	action: PlayerAction,
	input: PlayerActionInput
): string[] {
	const name = `"${requireName(input.name, BEDROCK_NAME)}"`;
	switch (action) {
		case "kick":
			return [withReason(`kick ${name}`, input.reason)];
		case "op":
			return [`op ${name}`];
		case "deop":
			return [`deop ${name}`];
		case "whitelist_add":
			return [`allowlist add ${name}`];
		case "whitelist_remove":
			return [`allowlist remove ${name}`];
		default:
			throw new PlayerActionError(`Bedrock does not support ${action}`);
	}
}

function sourceTarget(input: PlayerActionInput, allowUserId: boolean): string {
	if (input.steamId) {
		if (!STEAM_ID.test(input.steamId)) {
			throw new PlayerActionError("Invalid SteamID");
		}
		return input.steamId;
	}
	if (allowUserId && input.userId !== undefined) {
		return String(input.userId);
	}
	throw new PlayerActionError(
		allowUserId ? "A userId or SteamID is required" : "A SteamID is required"
	);
}

function sourceCommands(
	action: PlayerAction,
	input: PlayerActionInput
): string[] {
	switch (action) {
		case "kick":
			if (input.userId !== undefined || input.steamId) {
				return [
					withReason(`kickid ${sourceTarget(input, true)}`, input.reason),
				];
			}
			return [`kick "${requireName(input.name, BEDROCK_NAME)}"`];
		case "ban":
			// Permanent ban (0 minutes), kick now, persist to banned_user.cfg.
			return [`banid 0 ${sourceTarget(input, true)} kick`, "writeid"];
		case "pardon":
			return [`removeid ${sourceTarget(input, false)}`, "writeid"];
		default:
			throw new PlayerActionError(`Source servers do not support ${action}`);
	}
}

/**
 * Console command(s) for a player action, in execution order. Throws
 * {@link PlayerActionError} for unsupported actions or unsafe targets
 * (names are validated against strict patterns; reasons are stripped of
 * control characters and quotes, so nothing can inject a second command).
 */
export function playerActionCommands(
	gameId: GameId,
	input: PlayerActionInput
): string[] {
	const parsed = PlayerActionInputSchema.parse(input);
	if (!PLAYER_ACTIONS[gameId].includes(parsed.action)) {
		throw new PlayerActionError(
			`${parsed.action} is not available for this game`
		);
	}
	switch (gameId) {
		case "minecraft-java":
			return javaCommands(parsed.action, parsed);
		case "minecraft-bedrock":
			return bedrockCommands(parsed.action, parsed);
		case "tf2":
		case "cs2":
			return sourceCommands(parsed.action, parsed);
		default:
			throw new PlayerActionError(`Unknown game ${String(gameId)}`);
	}
}

export const PlayerActionResponseSchema = z.object({
	/** Commands that were sent, for the activity log / UI toast. */
	commands: z.array(z.string()),
	ok: z.literal(true),
});
export type PlayerActionResponse = z.infer<typeof PlayerActionResponseSchema>;
