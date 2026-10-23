import { z } from "zod";

/**
 * Game catalog. Every game is run inside a Docker container on the game VM by
 * the agent (`apps/agent`). The persistent data directory on the Hetzner
 * Volume is bind-mounted into the container at `dataMountPath`.
 */

export const GameIdSchema = z.enum([
	"minecraft-java",
	"minecraft-bedrock",
	"tf2",
	"cs2",
]);
export type GameId = z.infer<typeof GameIdSchema>;

export const PortSchema = z.object({
	/** Logical name, e.g. "game", "rcon", "sourcetv". */
	name: z.string(),
	port: z.number().int().min(1).max(65_535),
	protocol: z.enum(["tcp", "udp"]),
	/** Whether the port is opened publicly on the Hetzner Firewall. */
	public: z.boolean().default(true),
});
export type Port = z.infer<typeof PortSchema>;

/** A user-editable startup variable (env var passed to the container). */
export const GameVariableSchema = z.object({
	default: z.string(),
	description: z.string().optional(),
	/**
	 * UI grouping. "workshop" (CS2/TF2 Steam Workshop) and "modpack"
	 * (Minecraft Modrinth modpacks) are surfaced in the Mods tab instead of
	 * Settings; undefined = general startup variable.
	 */
	group: z.enum(["workshop", "modpack"]).optional(),
	key: z.string(),
	label: z.string(),
	options: z.array(z.string()).optional(),
	/** Changing this requires a container recreate (always true for env vars, kept for UI hints). */
	requiresRestart: z.boolean().default(true),
	type: z.enum(["string", "number", "boolean", "enum", "secret"]),
	/** When false the variable is shown read-only. */
	userEditable: z.boolean().default(true),
});
export type GameVariable = z.infer<typeof GameVariableSchema>;

export const GameDefinitionSchema = z.object({
	/** Files shown as "quick config" shortcuts in the panel, relative to the data dir. */
	configFiles: z.array(z.object({ label: z.string(), path: z.string() })),
	/** Absolute path inside the container where persistent data lives. */
	dataMountPath: z.string(),
	description: z.string(),
	docsUrl: z.string().url().optional(),
	/** Static env always passed to the container. Values may contain `{{MEMORY_MB}}` / `{{PORT_game}}` templates. */
	env: z.record(z.string(), z.string()),
	/** UID:GID the container writes files as (used by the agent to chown uploads). */
	fileOwner: z.string(),
	id: GameIdSchema,
	/** Docker image (pulled by the agent). */
	image: z.string(),
	/** Approximate first-install download size in GB (UI hint). */
	installSizeGb: z.number(),
	/** Minimum RAM in MB the plan must offer. */
	minMemoryMb: z.number().int(),
	name: z.string(),
	ports: z.array(PortSchema),
	/** How the agent counts players for auto-hibernate. */
	query: z.enum(["minecraft", "a2s", "none"]),
	shortName: z.string(),
	/** Regex (string) that, when matched in console output, marks the server as fully started. */
	startedPattern: z.string(),
	/** Console command used for graceful stop (sent to stdin) before SIGTERM. */
	stopCommand: z.string(),
	variables: z.array(GameVariableSchema),
});
export type GameDefinition = z.infer<typeof GameDefinitionSchema>;

export const GAMES: Record<GameId, GameDefinition> = {
	cs2: {
		configFiles: [
			{ label: "server.cfg", path: "game/csgo/cfg/server.cfg" },
			{
				label: "Competitive overrides",
				path: "game/csgo/cfg/gamemode_competitive_server.cfg",
			},
		],
		dataMountPath: "/home/steam/cs2-dedicated",
		description:
			"Competitive, casual, deathmatch or workshop maps with full cfg access.",
		docsUrl:
			"https://developer.valvesoftware.com/wiki/Counter-Strike_2/Dedicated_Servers",
		env: { CS2_PORT: "27015", TV_PORT: "27020" },
		fileOwner: "1000:1000",
		id: "cs2",
		image: "joedwards32/cs2:latest",
		installSizeGb: 60,
		minMemoryMb: 4096,
		name: "Counter-Strike 2",
		ports: [
			{ name: "game", port: 27_015, protocol: "udp", public: true },
			{ name: "rcon", port: 27_015, protocol: "tcp", public: true },
			{ name: "sourcetv", port: 27_020, protocol: "udp", public: true },
		],
		query: "a2s",
		shortName: "CS2",
		startedPattern: "GC Connection established|Host activate",
		stopCommand: "quit",
		variables: [
			{
				default: "Alchemy CS2",
				key: "CS2_SERVERNAME",
				label: "Server name",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "de_dust2",
				key: "CS2_STARTMAP",
				label: "Start map",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "competitive",
				key: "CS2_GAMEALIAS",
				label: "Game mode",
				options: ["competitive", "casual", "deathmatch", "wingman", "custom"],
				requiresRestart: true,
				type: "enum",
				userEditable: true,
			},
			{
				default: "10",
				key: "CS2_MAXPLAYERS",
				label: "Max players",
				requiresRestart: true,
				type: "number",
				userEditable: true,
			},
			{
				default: "",
				key: "CS2_RCONPW",
				label: "RCON password",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				key: "CS2_PW",
				label: "Join password",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				description:
					"Game Server Login Token (app 730). Required for public listing.",
				key: "SRCDS_TOKEN",
				label: "Steam GSLT",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				description:
					"Steam Workshop map id loaded on start (overrides Start map). joedwards32/cs2: CS2_HOST_WORKSHOP_MAP.",
				group: "workshop",
				key: "CS2_HOST_WORKSHOP_MAP",
				label: "Workshop map ID",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "",
				description:
					"Steam Workshop collection id to download; switch maps with ds_workshop_listmaps / ds_workshop_changelevel.",
				group: "workshop",
				key: "CS2_HOST_WORKSHOP_COLLECTION",
				label: "Workshop collection ID",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
		],
	},
	"minecraft-bedrock": {
		configFiles: [
			{ label: "server.properties", path: "server.properties" },
			{ label: "Allowlist", path: "allowlist.json" },
			{ label: "Permissions", path: "permissions.json" },
		],
		dataMountPath: "/data",
		description: "Cross-play for console, mobile and Windows players.",
		docsUrl: "https://github.com/itzg/docker-minecraft-bedrock-server",
		env: { EULA: "TRUE", TZ: "UTC" },
		fileOwner: "1000:1000",
		id: "minecraft-bedrock",
		image: "itzg/minecraft-bedrock-server:latest",
		installSizeGb: 0.2,
		minMemoryMb: 1024,
		name: "Minecraft: Bedrock Edition",
		ports: [{ name: "game", port: 19_132, protocol: "udp", public: true }],
		query: "none",
		shortName: "Bedrock",
		startedPattern: "Server started\\.",
		stopCommand: "stop",
		variables: [
			{
				default: "LATEST",
				key: "VERSION",
				label: "Bedrock version",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "Alchemy Bedrock",
				key: "SERVER_NAME",
				label: "Server name",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "survival",
				key: "GAMEMODE",
				label: "Game mode",
				options: ["survival", "creative", "adventure"],
				requiresRestart: true,
				type: "enum",
				userEditable: true,
			},
			{
				default: "10",
				key: "MAX_PLAYERS",
				label: "Max players",
				requiresRestart: true,
				type: "number",
				userEditable: true,
			},
		],
	},
	"minecraft-java": {
		configFiles: [
			{ label: "server.properties", path: "server.properties" },
			{ label: "Operators", path: "ops.json" },
			{ label: "Whitelist", path: "whitelist.json" },
		],
		dataMountPath: "/data",
		description:
			"Vanilla, Paper, Fabric, Forge or modpacks. Any version, one click.",
		docsUrl: "https://docker-minecraft-server.readthedocs.io",
		env: {
			CREATE_CONSOLE_IN_PIPE: "true",
			ENABLE_RCON: "true",
			EULA: "TRUE",
			MEMORY: "{{MEMORY_MB}}M",
			TZ: "UTC",
		},
		fileOwner: "1000:1000",
		id: "minecraft-java",
		image: "itzg/minecraft-server:latest",
		installSizeGb: 1,
		minMemoryMb: 2048,
		name: "Minecraft: Java Edition",
		ports: [
			{ name: "game", port: 25_565, protocol: "tcp", public: true },
			{ name: "rcon", port: 25_575, protocol: "tcp", public: false },
		],
		query: "minecraft",
		shortName: "Minecraft",
		startedPattern: String.raw`Done \([\d.]+s\)! For help, type "help"`,
		stopCommand: "stop",
		variables: [
			{
				default: "PAPER",
				key: "TYPE",
				label: "Server type",
				options: [
					"VANILLA",
					"PAPER",
					"PURPUR",
					"FABRIC",
					"FORGE",
					"NEOFORGE",
					"QUILT",
					"MODRINTH",
				],
				requiresRestart: true,
				type: "enum",
				userEditable: true,
			},
			{
				default: "LATEST",
				description: "LATEST, SNAPSHOT or an exact version like 1.21.4",
				key: "VERSION",
				label: "Minecraft version",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "An Alchemy server",
				key: "MOTD",
				label: "Message of the day",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "normal",
				key: "DIFFICULTY",
				label: "Difficulty",
				options: ["peaceful", "easy", "normal", "hard"],
				requiresRestart: true,
				type: "enum",
				userEditable: true,
			},
			{
				default: "20",
				key: "MAX_PLAYERS",
				label: "Max players",
				requiresRestart: true,
				type: "number",
				userEditable: true,
			},
			{
				default: "true",
				key: "ONLINE_MODE",
				label: "Online mode",
				requiresRestart: true,
				type: "boolean",
				userEditable: true,
			},
			{
				default: "",
				description:
					'Modrinth modpack slug, project id or page URL (used when Server type is MODRINTH), e.g. "cobblemon-fabric".',
				group: "modpack",
				key: "MODRINTH_MODPACK",
				label: "Modrinth modpack",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "",
				description:
					"Optional modpack version id or number; empty = newest for the Minecraft version.",
				group: "modpack",
				key: "MODRINTH_VERSION",
				label: "Modpack version",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
		],
	},
	tf2: {
		configFiles: [
			{ label: "server.cfg", path: "tf/cfg/server.cfg" },
			{ label: "Map cycle", path: "tf/cfg/mapcycle.txt" },
			{ label: "MOTD", path: "tf/cfg/motd.txt" },
		],
		dataMountPath: "/home/steam/tf-dedicated",
		description: "Dedicated SRCDS with SourceMod-ready file access and RCON.",
		docsUrl: "https://developer.valvesoftware.com/wiki/Source_Dedicated_Server",
		env: { SRCDS_PORT: "27015", SRCDS_TV_PORT: "27020" },
		fileOwner: "1000:1000",
		id: "tf2",
		image: "cm2network/tf2:latest",
		installSizeGb: 12,
		minMemoryMb: 2048,
		name: "Team Fortress 2",
		ports: [
			{ name: "game", port: 27_015, protocol: "udp", public: true },
			{ name: "rcon", port: 27_015, protocol: "tcp", public: true },
			{ name: "sourcetv", port: 27_020, protocol: "udp", public: true },
		],
		query: "a2s",
		shortName: "TF2",
		startedPattern:
			"VAC secure mode is activated|Connection to Steam servers successful",
		stopCommand: "quit",
		variables: [
			{
				default: "Alchemy TF2",
				key: "SRCDS_HOSTNAME",
				label: "Server name",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "ctf_2fort",
				key: "SRCDS_STARTMAP",
				label: "Start map",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "24",
				key: "SRCDS_MAXPLAYERS",
				label: "Max players",
				requiresRestart: true,
				type: "number",
				userEditable: true,
			},
			{
				default: "3",
				description: "Steam master server region code (255 = world)",
				key: "SRCDS_REGION",
				label: "Region",
				requiresRestart: true,
				type: "number",
				userEditable: true,
			},
			{
				default: "",
				key: "SRCDS_RCONPW",
				label: "RCON password",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				key: "SRCDS_PW",
				label: "Join password",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				description:
					"Game Server Login Token from steamcommunity.com/dev/managegameservers (app 440)",
				key: "SRCDS_TOKEN",
				label: "Steam GSLT",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				description:
					'Steam Web API key (steamcommunity.com/dev/apikey), required for Workshop maps. Then set Start map to "workshop/<id>".',
				group: "workshop",
				key: "SRCDS_WORKSHOP_AUTHKEY",
				label: "Workshop API key",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
		],
	},
};

export const GAME_LIST: GameDefinition[] = Object.values(GAMES);

export function getGame(id: string): GameDefinition | undefined {
	return GameIdSchema.safeParse(id).success ? GAMES[id as GameId] : undefined;
}

/**
 * Resolve the container env for a game: static env + variable defaults +
 * user overrides, with `{{MEMORY_MB}}` and `{{PORT_<name>}}` templates expanded.
 */
export function resolveGameEnv(
	game: GameDefinition,
	overrides: Record<string, string>,
	ctx: { memoryMb: number }
): Record<string, string> {
	const env: Record<string, string> = { ...game.env };
	for (const variable of game.variables) {
		const value = overrides[variable.key] ?? variable.default;
		if (value !== "") {
			env[variable.key] = value;
		}
	}
	const expand = (value: string) =>
		value
			.replaceAll("{{MEMORY_MB}}", String(ctx.memoryMb))
			.replace(/\{\{PORT_(\w+)\}\}/g, (_, name: string) =>
				String(game.ports.find((p) => p.name === name)?.port ?? "")
			);
	return Object.fromEntries(
		Object.entries(env).map(([k, v]) => [k, expand(v)])
	);
}
