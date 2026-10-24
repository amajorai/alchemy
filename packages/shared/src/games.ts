import { z } from "zod";

import { PlanIdSchema } from "./plans";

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
	 * Always pass the variable to the container, even when its value is
	 * empty (v3 H1). Used where the image's own default for an unset
	 * variable is guessable (TF2's join password `SRCDS_PW`): an empty value
	 * means "no password", not "whatever the image ships with".
	 */
	forceEmpty: z.boolean().optional(),
	/**
	 * Server-generated secret (v3 H1). `"random32"`: when the server is
	 * created without an override, the control plane stores
	 * `randomBytes(GENERATED_SECRET_BYTES).toString("base64url")` (32 chars)
	 * as a secret override; the runtime config falls back to an HMAC of the
	 * server secret if the value still resolves empty.
	 */
	generate: z.enum(["random32"]).optional(),
	/**
	 * UI grouping. "workshop" (CS2/TF2 Steam Workshop) and "modpack"
	 * (Minecraft Modrinth modpacks) are surfaced in the Mods tab instead of
	 * Settings; undefined = general startup variable.
	 */
	group: z.enum(["workshop", "modpack"]).optional(),
	key: z.string(),
	label: z.string(),
	options: z.array(z.string()).optional(),
	/**
	 * v5 B10: while this variable is empty, internet players cannot join
	 * (CS2 without a GSLT is LAN-only). The wizard, Startup variables tab
	 * and Connect card warn; the server still starts.
	 */
	requiredForPublicPlay: z.boolean().optional(),
	/** Changing this requires a container recreate (always true for env vars, kept for UI hints). */
	requiresRestart: z.boolean().default(true),
	type: z.enum(["string", "number", "boolean", "enum", "secret"]),
	/** When false the variable is shown read-only. */
	userEditable: z.boolean().default(true),
});
export type GameVariable = z.infer<typeof GameVariableSchema>;

/** Matches a digest-pinned reference: `<repository>@sha256:<64 hex>`. */
const IMAGE_DIGEST_SUFFIX = /@sha256:[a-f0-9]{64}$/;
/**
 * A Docker image reference: `[registry[:port]/]path[:tag][@sha256:<hex>]`.
 * Lower-case repository components, tags of `[\w][\w.-]{0,127}`.
 */
const IMAGE_REFERENCE =
	/^[a-z0-9][a-z0-9._-]*(:[0-9]{1,5})?(\/[a-z0-9][a-z0-9._-]*)*(:[\w][\w.-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
/** Trailing `:tag` of a reference (a `:port` is always followed by `/`). */
const IMAGE_TAG_SUFFIX = /:[\w][\w.-]{0,127}$/;

/** Any Docker image reference: a tag (`repo:tag`) or a digest (`repo@sha256:…`). */
export const ImageReferenceSchema = z
	.string()
	.max(255)
	.regex(IMAGE_REFERENCE, { message: "Must be a Docker image reference" });

/** True when `image` is pinned by digest (`repo@sha256:<64 hex>`, v3 H5). */
export function isDigestPinnedImage(image: string): boolean {
	return IMAGE_DIGEST_SUFFIX.test(image);
}

/** Repository part of an image reference (tag and digest removed). */
export function imageRepository(image: string): string {
	return image.replace(IMAGE_DIGEST_SUFFIX, "").replace(IMAGE_TAG_SUFFIX, "");
}

/**
 * Digest-pinned reference for an image: `pinImageDigest("itzg/x:latest",
 * "sha256:ab…")` is `"itzg/x@sha256:ab…"`. Used by the digest resolver
 * script (`imageTag` -> `image`). Throws on a malformed digest.
 */
export function pinImageDigest(image: string, digest: string): string {
	const pinned = `${imageRepository(image)}@${digest}`;
	if (!isDigestPinnedImage(pinned)) {
		throw new Error(`Invalid image digest "${digest}"`);
	}
	return pinned;
}

/**
 * Linux capabilities the game container gets back after `--cap-drop ALL`
 * (v3 H2) unless the game sets `capAdd`. Enough for images whose entrypoint
 * chowns the data dir and drops to the game user (itzg, SteamCMD images).
 */
export const DEFAULT_CONTAINER_CAP_ADD = [
	"CHOWN",
	"SETUID",
	"SETGID",
	"DAC_OVERRIDE",
	"FOWNER",
] as const;
/** `--pids-limit` of the game container unless the game sets `pidsLimit`. */
export const DEFAULT_CONTAINER_PIDS_LIMIT = 2048;

/** A Linux capability name without the `CAP_` prefix, e.g. "NET_BIND_SERVICE". */
export const CapabilitySchema = z
	.string()
	.regex(/^[A-Z][A-Z_]{1,31}$/, { message: "Must be a capability name" });

/**
 * Values that must never be the effective RCON password of a game whose
 * RCON port is public (v3 H1). Compared case-insensitively after trimming
 * (see {@link isWeakSecret}).
 */
export const WEAK_SECRETS = ["changeme", ""] as const;
/** Random bytes behind a `generate: "random32"` value (base64url: 32 chars). */
export const GENERATED_SECRET_BYTES = 24;

export function isWeakSecret(value: string | undefined): boolean {
	const normalized = (value ?? "").trim().toLowerCase();
	return (WEAK_SECRETS as readonly string[]).includes(normalized);
}

export const GameEulaSchema = z.object({
	/** Env var the container reads, e.g. "EULA". */
	envKey: z.string(),
	/** Value that signals acceptance, e.g. "TRUE". */
	envValue: z.string(),
	name: z.string(),
	url: z.string().url(),
});
export type GameEula = z.infer<typeof GameEulaSchema>;

/** The Minecraft EULA (both editions). */
export const MINECRAFT_EULA: GameEula = {
	envKey: "EULA",
	envValue: "TRUE",
	name: "Minecraft End User License Agreement",
	url: "https://aka.ms/MinecraftEULA",
};

/** Mojang's required disclaimer for Minecraft-related services (B7). */
export const MINECRAFT_DISCLAIMER =
	"NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.";

export const GameDefinitionSchema = z.object({
	/**
	 * Capabilities added back after `--cap-drop ALL` (v3 H2); defaults to
	 * {@link DEFAULT_CONTAINER_CAP_ADD}. Read through {@link gameContainerLimits}.
	 */
	capAdd: z.array(CapabilitySchema).max(32).optional(),
	/** Files shown as "quick config" shortcuts in the panel, relative to the data dir. */
	configFiles: z.array(z.object({ label: z.string(), path: z.string() })),
	/** Absolute path inside the container where persistent data lives. */
	dataMountPath: z.string(),
	description: z.string(),
	docsUrl: z.string().url().optional(),
	/** Static env always passed to the container. Values may contain `{{MEMORY_MB}}` / `{{PORT_game}}` templates. */
	env: z.record(z.string(), z.string()),
	/**
	 * v5 B7: a license the server operator must accept before the game may
	 * run. Creating a server needs `acceptEula: true`; the container gets
	 * `envKey=envValue` only once accepted (see {@link resolveGameEnv}).
	 */
	eula: GameEulaSchema.optional(),
	/** UID:GID the container writes files as (used by the agent to chown uploads). */
	fileOwner: z.string(),
	/**
	 * v5 H10: conservative upper bound of the first boot (create → joinable,
	 * image pull and game download included), in minutes. Shown instead of
	 * a generic "under a minute"; update from measured p95s.
	 */
	firstBootMinutes: z.number().int().min(1).optional(),
	id: GameIdSchema,
	/**
	 * Docker image the agent pulls. v3 H5: a digest-pinned reference
	 * (`repo@sha256:…`) written by `scripts/resolve-image-digests.ts`; a tag
	 * reference is still accepted until the digests are filled in (the
	 * agent refuses digest-less images only in production behind a flag).
	 */
	image: ImageReferenceSchema,
	/**
	 * Human-readable tag reference (`repo:tag`) shown in the UI and resolved
	 * to `image`'s digest by the weekly digest-bump job. Never pulled.
	 */
	imageTag: ImageReferenceSchema,
	/** Approximate first-install download size in GB (UI hint). */
	installSizeGb: z.number(),
	/** Minimum RAM in MB the plan must offer. */
	minMemoryMb: z.number().int(),
	name: z.string(),
	/** `--pids-limit` of the container (v3 H2); defaults to {@link DEFAULT_CONTAINER_PIDS_LIMIT}. */
	pidsLimit: z.number().int().min(64).max(65_536).optional(),
	ports: z.array(PortSchema),
	/** How the agent counts players for auto-hibernate. */
	query: z.enum(["minecraft", "a2s", "none"]),
	/**
	 * The one plan highlighted (and preselected) for this game in the
	 * pricing and deploy UI (v3 U1). Must support the game.
	 */
	recommendedPlan: PlanIdSchema,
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
		firstBootMinutes: 30,
		id: "cs2",
		image:
			"joedwards32/cs2@sha256:1d79d5323380e974db0194706ede60f8898c6833a5694a5c9a6ac1f1fbdc23a3",
		imageTag: "joedwards32/cs2:latest",
		installSizeGb: 60,
		minMemoryMb: 4096,
		name: "Counter-Strike 2",
		ports: [
			{ name: "game", port: 27_015, protocol: "udp", public: true },
			{ name: "rcon", port: 27_015, protocol: "tcp", public: true },
			{ name: "sourcetv", port: 27_020, protocol: "udp", public: true },
		],
		query: "a2s",
		recommendedPlan: "blaze",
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
				generate: "random32",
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
					"Game Server Login Token (app 730). Without it the server is LAN-only: nobody can join over the internet.",
				key: "SRCDS_TOKEN",
				label: "Steam GSLT",
				requiredForPublicPlay: true,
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
		env: { TZ: "UTC" },
		eula: MINECRAFT_EULA,
		fileOwner: "1000:1000",
		firstBootMinutes: 5,
		id: "minecraft-bedrock",
		image:
			"itzg/minecraft-bedrock-server@sha256:cffda8758bd546e623cedaae33e79af6be3e0b92ab00522d5cfd139f8029d073",
		imageTag: "itzg/minecraft-bedrock-server:latest",
		installSizeGb: 0.2,
		minMemoryMb: 1024,
		name: "Minecraft: Bedrock Edition",
		ports: [{ name: "game", port: 19_132, protocol: "udp", public: true }],
		query: "none",
		recommendedPlan: "spark",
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
			{
				default: "",
				description:
					'Active world in worlds/ (itzg LEVEL_NAME); empty = "Bedrock level". Managed from the Worlds tab.',
				key: "LEVEL_NAME",
				label: "World",
				requiresRestart: true,
				type: "string",
				userEditable: false,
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
			MEMORY: "{{MEMORY_MB}}M",
			TZ: "UTC",
		},
		eula: MINECRAFT_EULA,
		fileOwner: "1000:1000",
		firstBootMinutes: 6,
		id: "minecraft-java",
		image:
			"itzg/minecraft-server@sha256:3168dfa30c35fa1f99b8edde120f934a03ee780fcf905f450a1dbd9551d719f5",
		imageTag: "itzg/minecraft-server:latest",
		installSizeGb: 1,
		minMemoryMb: 2048,
		name: "Minecraft: Java Edition",
		ports: [
			{ name: "game", port: 25_565, protocol: "tcp", public: true },
			{ name: "rcon", port: 25_575, protocol: "tcp", public: false },
		],
		query: "minecraft",
		recommendedPlan: "ember",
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
					"AUTO_CURSEFORGE",
					"FTBA",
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
			{
				default: "",
				description:
					'CurseForge modpack slug (used when Server type is AUTO_CURSEFORGE), e.g. "all-the-mods-10".',
				group: "modpack",
				key: "CF_SLUG",
				label: "CurseForge modpack",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "",
				description: "Optional CurseForge file id; empty = newest.",
				group: "modpack",
				key: "CF_FILE_ID",
				label: "CurseForge file id",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "",
				description:
					"Feed The Beast modpack id (used when Server type is FTBA), e.g. 126.",
				group: "modpack",
				key: "FTB_MODPACK_ID",
				label: "FTB modpack id",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "",
				description: "Optional FTB version id; empty = newest.",
				group: "modpack",
				key: "FTB_MODPACK_VERSION_ID",
				label: "FTB version id",
				requiresRestart: true,
				type: "string",
				userEditable: true,
			},
			{
				default: "",
				description:
					'Active world directory (itzg LEVEL); empty = "world". Managed from the Worlds tab.',
				key: "LEVEL",
				label: "World",
				requiresRestart: true,
				type: "string",
				userEditable: false,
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
		firstBootMinutes: 12,
		id: "tf2",
		image:
			"cm2network/tf2@sha256:39c03ecbee022350a13aec49c7948263c00b5a0d5874b72faf0f4193de863e7b",
		imageTag: "cm2network/tf2:latest",
		installSizeGb: 12,
		minMemoryMb: 2048,
		name: "Team Fortress 2",
		ports: [
			{ name: "game", port: 27_015, protocol: "udp", public: true },
			{ name: "rcon", port: 27_015, protocol: "tcp", public: true },
			{ name: "sourcetv", port: 27_020, protocol: "udp", public: true },
		],
		query: "a2s",
		recommendedPlan: "ember",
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
				generate: "random32",
				key: "SRCDS_RCONPW",
				label: "RCON password",
				requiresRestart: true,
				type: "secret",
				userEditable: true,
			},
			{
				default: "",
				forceEmpty: true,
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

/** Container hardening limits of a game with the defaults applied (v3 H2). */
export function gameContainerLimits(game: GameDefinition): {
	capAdd: string[];
	pidsLimit: number;
} {
	return {
		capAdd: [...(game.capAdd ?? DEFAULT_CONTAINER_CAP_ADD)],
		pidsLimit: game.pidsLimit ?? DEFAULT_CONTAINER_PIDS_LIMIT,
	};
}

/** Keys of the variables the control plane generates at create time (v3 H1). */
export function generatedVariableKeys(game: GameDefinition): string[] {
	return game.variables
		.filter((variable) => variable.generate !== undefined)
		.map((variable) => variable.key);
}

/** Whether the game exposes RCON on a public port (weak RCON secrets are then refused, v3 H1). */
export function hasPublicRcon(game: GameDefinition): boolean {
	return game.ports.some((port) => port.name === "rcon" && port.public);
}

/**
 * Resolve the container env for a game: static env + variable defaults +
 * user overrides (empty values are left out unless the variable is
 * `forceEmpty`), with `{{MEMORY_MB}}` and `{{PORT_<name>}}` templates expanded.
 *
 * v5 B7: for a game with an `eula`, `eula.envKey=eula.envValue` is added
 * only when `ctx.eulaAccepted` is true (see {@link eulaEnvAllowed}).
 * Omitting `eulaAccepted` keeps the pre-v5 behaviour (accepted) for
 * callers that predate the field.
 */
export function resolveGameEnv(
	game: GameDefinition,
	overrides: Record<string, string>,
	ctx: { eulaAccepted?: boolean; memoryMb: number }
): Record<string, string> {
	const env: Record<string, string> = { ...game.env };
	if (game.eula && (ctx.eulaAccepted ?? true)) {
		env[game.eula.envKey] = game.eula.envValue;
	}
	for (const variable of game.variables) {
		const value = overrides[variable.key] ?? variable.default;
		if (value !== "" || variable.forceEmpty) {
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

/** Whether creating or (re)starting a server of this game needs EULA acceptance (B7). */
export function gameRequiresEula(game: GameDefinition): boolean {
	return game.eula !== undefined;
}

/**
 * Whether the runtime config may carry the EULA env (B7): the game has
 * none, the operator accepted it, or the server predates v5 and has not
 * been restarted or redeployed by a user since (`legacy`; those actions
 * are refused with 409 `eula_required` until accepted).
 */
export function eulaEnvAllowed(
	game: GameDefinition,
	server: { eulaAcceptedAt: Date | string | null | undefined; legacy: boolean }
): boolean {
	return (
		game.eula === undefined ||
		(server.eulaAcceptedAt !== null && server.eulaAcceptedAt !== undefined) ||
		server.legacy
	);
}

/**
 * Variables marked `requiredForPublicPlay` that resolve empty with these
 * overrides (B10): the UI warns that internet players cannot join.
 */
export function missingPublicPlayVariables(
	game: GameDefinition,
	overrides: Record<string, string>
): GameVariable[] {
	return game.variables.filter(
		(variable) =>
			variable.requiredForPublicPlay === true &&
			(overrides[variable.key] ?? variable.default).trim() === ""
	);
}
