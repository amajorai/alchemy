import type { GameServerDto } from "@alchemy/shared/api";
import type { GameId } from "@alchemy/shared/games";
import {
	broadcastCommand,
	saveWorldCommand,
} from "@alchemy/shared/schedule-templates";

export interface QuickCommand {
	/** Placeholder for the argument when the command contains `{arg}`. */
	argPlaceholder?: string;
	/** Command sent as-is, or a template where the user fills in `{arg}` first. */
	command: string;
	label: string;
}

const ARG = "{arg}";

/**
 * Quick commands under the console input. The broadcast and save commands
 * come from `@alchemy/shared/schedule-templates` so the chips and the
 * schedule templates always send the same text (v7 P2).
 */
function messageCommand(gameId: GameId): QuickCommand {
	return {
		argPlaceholder: "message",
		command: broadcastCommand(gameId, ARG),
		label: "say",
	};
}

function saveCommands(gameId: GameId): QuickCommand[] {
	const save = saveWorldCommand(gameId);
	return save ? [{ command: save, label: save }] : [];
}

function minecraftJava(gameId: GameId): QuickCommand[] {
	return [
		{ command: "list", label: "list" },
		...saveCommands(gameId),
		{
			argPlaceholder: "player",
			command: `whitelist add ${ARG}`,
			label: "whitelist add",
		},
		{ argPlaceholder: "player", command: `op ${ARG}`, label: "op" },
		messageCommand(gameId),
		{ command: "time set day", label: "time set day" },
		{ command: "weather clear", label: "weather clear" },
		{ command: "tps", label: "tps" },
	];
}

function minecraftBedrock(gameId: GameId): QuickCommand[] {
	return [
		{ command: "list", label: "list" },
		{
			argPlaceholder: "player",
			command: `allowlist add ${ARG}`,
			label: "allowlist add",
		},
		{ argPlaceholder: "player", command: `op ${ARG}`, label: "op" },
		messageCommand(gameId),
		{ command: "time set day", label: "time set day" },
		{ command: "weather clear", label: "weather clear" },
	];
}

function source(gameId: GameId): QuickCommand[] {
	return [
		{ command: "status", label: "status" },
		{
			argPlaceholder: "map",
			command: `changelevel ${ARG}`,
			label: "changelevel",
		},
		messageCommand(gameId),
		{ command: "mp_restartgame 1", label: "restart round" },
		{ command: "users", label: "users" },
		{ command: "maps *", label: "maps" },
	];
}

const CS2_EXTRA: QuickCommand[] = [
	{ command: "mp_warmup_end", label: "end warmup" },
	{ argPlaceholder: "0|1|2", command: `bot_quota ${ARG}`, label: "bot_quota" },
];

export function quickCommands(gameId: GameId): QuickCommand[] {
	switch (gameId) {
		case "minecraft-java":
			return minecraftJava(gameId);
		case "minecraft-bedrock":
			return minecraftBedrock(gameId);
		case "cs2":
			return [...source(gameId), ...CS2_EXTRA];
		default:
			return source(gameId);
	}
}

export function isSourceGame(gameId: GameId): boolean {
	return gameId === "tf2" || gameId === "cs2";
}

export interface ConnectInstructions {
	/** Address (host:port) to show and copy, or null when not known yet. */
	address: string | null;
	/** What to copy for one-click joining (e.g. the full `connect` command). */
	copyValue: string | null;
	/** steam:// URL for Source games. */
	joinUrl: string | null;
	steps: string[];
}

export function connectInstructions(
	server: GameServerDto
): ConnectInstructions {
	const address = server.connectAddress;
	if (!address) {
		return {
			address: null,
			copyValue: null,
			joinUrl: null,
			steps: [
				"Your connect address appears here as soon as the server has a public IP.",
			],
		};
	}
	switch (server.gameId) {
		case "minecraft-java":
			return {
				address,
				copyValue: address,
				joinUrl: null,
				steps: [
					"Open Minecraft: Java Edition and click Multiplayer.",
					"Choose Add Server (or Direct Connection).",
					`Paste ${address} as the server address and join.`,
				],
			};
		case "minecraft-bedrock": {
			const [host, port = "19132"] = splitHostPort(address);
			return {
				address,
				copyValue: address,
				joinUrl: null,
				steps: [
					"Open Minecraft (Bedrock) and go to Play → Servers.",
					"Scroll down and tap Add Server.",
					`Server address: ${host} · Port: ${port}.`,
				],
			};
		}
		default: {
			const command = `connect ${address}`;
			return {
				address,
				copyValue: command,
				joinUrl: `steam://connect/${address}`,
				steps: [
					"Enable the developer console in the game's settings.",
					"Open the console with the ~ key.",
					`Run: ${command}`,
				],
			};
		}
	}
}

/** Split "host:port" (also handles "[ipv6]:port"). */
export function splitHostPort(address: string): [string, string | undefined] {
	if (address.startsWith("[")) {
		const end = address.indexOf("]");
		const host = address.slice(1, end);
		const rest = address.slice(end + 1);
		return [host, rest.startsWith(":") ? rest.slice(1) : undefined];
	}
	const index = address.lastIndexOf(":");
	if (index === -1 || address.indexOf(":") !== index) {
		return [address, undefined];
	}
	return [address.slice(0, index), address.slice(index + 1)];
}

export function suggestedPrompts(gameId: GameId): string[] {
	const common = [
		"Why did my server crash? Check the console.",
		"How are CPU and memory doing right now?",
	];
	switch (gameId) {
		case "minecraft-java":
			return [
				...common,
				"Set the difficulty to hard and enable PvP in server.properties.",
				"Who is online right now?",
				"Add Notch to the whitelist and turn the whitelist on.",
			];
		case "minecraft-bedrock":
			return [
				...common,
				"Change the gamemode to creative in server.properties.",
				"Add a player to the allowlist.",
			];
		case "cs2":
			return [
				...common,
				"Set up a 5v5 competitive config with overtime enabled in server.cfg.",
				"Change the map to de_mirage.",
			];
		default:
			return [
				...common,
				"Write a server.cfg for a casual 24-player 2fort server.",
				"Add pl_upward and koth_harvest_final to the map cycle.",
			];
	}
}

/** v7 P5: console filter (over a stripped-ANSI copy of the buffered lines). */
export const CONSOLE_FILTERS = ["all", "problems", "chat", "commands"] as const;
export type ConsoleFilter = (typeof CONSOLE_FILTERS)[number];

export const CONSOLE_FILTER_LABELS: Record<ConsoleFilter, string> = {
	all: "All",
	chat: "Chat",
	commands: "Commands",
	problems: "Warnings & errors",
};

/** `> cmd` local echo of a command sent from this browser (ANSI stripped). */
const LOCAL_ECHO_LINE = /^> \S/;

/** `[12:00:00] [Server thread/WARN]:`, `[12:00:00 ERROR]:`, stack traces. */
const MINECRAFT_JAVA_PROBLEMS =
	/\[[^\]]*[/ ](?:WARN|ERROR|FATAL)\]|Exception\b|^\s*at [\w$.]+\(|^Caused by: /;
/** `<Steve> hi`, `[Not Secure] <Steve> hi`, `[Server] hi`, `* Steve waves`. */
const MINECRAFT_JAVA_CHAT =
	/\]:\s+(?:\[Not Secure\]\s+)?(?:<[^>]+>\s|\[Server\]\s|\* \S+ )/;
const MINECRAFT_JAVA_COMMANDS = / issued server command: |\[Rcon(?:: |\])/;

/** `[2026-01-01 12:00:00:000 ERROR] …`. */
const MINECRAFT_BEDROCK_PROBLEMS = /\b(?:WARN|ERROR)\]|\bERROR\b/;
const MINECRAFT_BEDROCK_CHAT = /\]\s+(?:<[^>]+>|\[Server\])\s/;
const MINECRAFT_BEDROCK_COMMANDS = /\bcommand\b.*\b(?:executed|issued)\b/i;

const SOURCE_PROBLEMS = /\b(?:warning|error|failed|fatal)\b/i;
/** `"Name<2><[U:1:123]><Red>" say "hi"` and `Console: hi`. */
const SOURCE_CHAT = /"[^"]*<\d+><[^>]*><[^>]*>" say(?:_team)? "|^Console: /;
const SOURCE_COMMANDS = /\brcon from "[^"]*": command "|^\] \S/;

interface ConsolePatterns {
	chat: RegExp;
	commands: RegExp;
	problems: RegExp;
}

/** Per-game console filter patterns. */
export function consolePatterns(gameId: GameId): ConsolePatterns {
	switch (gameId) {
		case "minecraft-java":
			return {
				chat: MINECRAFT_JAVA_CHAT,
				commands: MINECRAFT_JAVA_COMMANDS,
				problems: MINECRAFT_JAVA_PROBLEMS,
			};
		case "minecraft-bedrock":
			return {
				chat: MINECRAFT_BEDROCK_CHAT,
				commands: MINECRAFT_BEDROCK_COMMANDS,
				problems: MINECRAFT_BEDROCK_PROBLEMS,
			};
		default:
			return {
				chat: SOURCE_CHAT,
				commands: SOURCE_COMMANDS,
				problems: SOURCE_PROBLEMS,
			};
	}
}

/** Whether a stripped console line belongs to `filter` for `gameId`. */
export function consoleLineMatches(
	gameId: GameId,
	filter: ConsoleFilter,
	line: string
): boolean {
	if (filter === "all") {
		return true;
	}
	if (filter === "commands" && LOCAL_ECHO_LINE.test(line)) {
		return true;
	}
	return consolePatterns(gameId)[filter].test(line);
}
