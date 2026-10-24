import type { GameServerDto } from "@alchemy/shared/api";
import type { GameId } from "@alchemy/shared/games";

export interface QuickCommand {
	/** Placeholder for the argument when the command contains `{arg}`. */
	argPlaceholder?: string;
	/** Command sent as-is, or a template where the user fills in `{arg}` first. */
	command: string;
	label: string;
}

const MINECRAFT_JAVA: QuickCommand[] = [
	{ command: "list", label: "list" },
	{ command: "save-all", label: "save-all" },
	{
		argPlaceholder: "player",
		command: "whitelist add {arg}",
		label: "whitelist add",
	},
	{ argPlaceholder: "player", command: "op {arg}", label: "op" },
	{ argPlaceholder: "message", command: "say {arg}", label: "say" },
	{ command: "time set day", label: "time set day" },
	{ command: "weather clear", label: "weather clear" },
	{ command: "tps", label: "tps" },
];

const MINECRAFT_BEDROCK: QuickCommand[] = [
	{ command: "list", label: "list" },
	{
		argPlaceholder: "player",
		command: "allowlist add {arg}",
		label: "allowlist add",
	},
	{ argPlaceholder: "player", command: "op {arg}", label: "op" },
	{ argPlaceholder: "message", command: "say {arg}", label: "say" },
	{ command: "time set day", label: "time set day" },
	{ command: "weather clear", label: "weather clear" },
];

const SOURCE: QuickCommand[] = [
	{ command: "status", label: "status" },
	{ argPlaceholder: "map", command: "changelevel {arg}", label: "changelevel" },
	{ argPlaceholder: "message", command: "say {arg}", label: "say" },
	{ command: "mp_restartgame 1", label: "restart round" },
	{ command: "users", label: "users" },
	{ command: "maps *", label: "maps" },
];

const CS2_EXTRA: QuickCommand[] = [
	{ command: "mp_warmup_end", label: "end warmup" },
	{ argPlaceholder: "0|1|2", command: "bot_quota {arg}", label: "bot_quota" },
];

export function quickCommands(gameId: GameId): QuickCommand[] {
	switch (gameId) {
		case "minecraft-java":
			return MINECRAFT_JAVA;
		case "minecraft-bedrock":
			return MINECRAFT_BEDROCK;
		case "cs2":
			return [...SOURCE, ...CS2_EXTRA];
		default:
			return SOURCE;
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
