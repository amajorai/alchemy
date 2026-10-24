import { z } from "zod";

import type { GameId } from "./games";

/**
 * World management (v4 F8), Minecraft Java and Bedrock. The agent (feature
 * "worlds") implements the `world.*` RPCs on the data root; the control
 * plane exposes them under `/api/servers/:id/worlds`:
 *
 *   GET    /api/servers/:id/worlds                          -> WorldsResponse          [files.read]
 *   POST   /api/servers/:id/worlds/activate  ActivateWorldInput -> WorldsResponse      [files.write + power]
 *   POST   /api/servers/:id/worlds/reset     ResetWorldInput    -> WorldsResponse      [files.write + power]
 *   POST   /api/servers/:id/worlds/import    ImportWorldInput   -> WorldsResponse      [files.write + power]
 *   POST   /api/servers/:id/worlds/download  { name }       -> { path }               [files.read + files.write]
 *          (compresses the world with `fs.compress` to WORLD_EXPORT_DIR/<name>-<date>.zip;
 *           the client then downloads it with GET /files/download?path=)
 *   DELETE /api/servers/:id/worlds/:name                    -> WorldsResponse          [files.write]
 *
 * Every mutation that touches the active world stops the game first and
 * starts it again afterwards when it was running; `activate`, `reset` and
 * `import` take an automatic local backup first (named
 * `Before world <action> <date>`) unless `backup: false`.
 *
 * Layouts:
 * - Java: the active world is `level-name` in `server.properties` (default
 *   "world"); itzg's `LEVEL` env var overrides it on start, so the agent
 *   writes both (`server.properties` and the `LEVEL` override the control
 *   plane sets via `config.apply`, see {@link WORLD_LEVEL_VARIABLE}). Paper/Purpur/
 *   Spigot split dimensions into `<name>`, `<name>_nether`, `<name>_the_end`;
 *   vanilla/Fabric/Forge keep `DIM-1` / `DIM1` inside `<name>`. Both are
 *   detected (`WorldInfo.layout`).
 * - Bedrock: worlds live in `worlds/<name>` (contains `level.dat` + `db/`),
 *   the active one is `level-name` in `server.properties`.
 *
 * Import (`world.import`): `path` is an archive (.zip, .tar.gz, .tgz,
 * .mcworld) or a directory relative to the data root (uploaded through the
 * file manager first). The agent extracts into a temp dir with the
 * zip-bomb guard, then finds the world root: the shallowest directory
 * containing `level.dat` (nested roots such as `MyWorld/MyWorld/level.dat`
 * or `saves/x/level.dat` are handled; more than one candidate at the same
 * depth = `invalid_params`). Java worlds imported into a Paper-type server
 * are converted to the split layout (`DIM-1` -> `<name>_nether/DIM-1`,
 * `DIM1` -> `<name>_the_end/DIM1`) and vice versa. `.mcworld` is a zip of a
 * Bedrock world root (Bedrock servers only).
 */

/** Games with world management. */
export const WORLD_GAMES = [
	"minecraft-java",
	"minecraft-bedrock",
] as const satisfies readonly GameId[];

/** World directory names: no path separators, no leading dot. */
export const WORLD_NAME_PATTERN = /^[A-Za-z0-9][\w .-]{0,63}$/;
export const WORLD_NAME_MAX_CHARS = 64;
/** Max worlds reported by `world.list`. */
export const MAX_WORLDS = 100;
/** Seeds: Java accepts any string (hashed) or a 64-bit integer. */
export const WORLD_SEED_MAX_CHARS = 64;
/** Where `/worlds/download` writes the export archive (relative to the data root). */
export const WORLD_EXPORT_DIR = "exports";
/** Startup variable the control plane sets to the active world (itzg `LEVEL` / bedrock `LEVEL_NAME`). */
export const WORLD_LEVEL_VARIABLE: Record<
	(typeof WORLD_GAMES)[number],
	string
> = {
	"minecraft-bedrock": "LEVEL_NAME",
	"minecraft-java": "LEVEL",
};
/** World the game uses when the level variable is empty. */
export const DEFAULT_WORLD_NAME: Record<(typeof WORLD_GAMES)[number], string> =
	{
		"minecraft-bedrock": "Bedrock level",
		"minecraft-java": "world",
	};
/** Archive extensions `world.import` accepts. */
export const WORLD_IMPORT_EXTENSIONS = [
	".zip",
	".tar.gz",
	".tgz",
	".tar",
	".mcworld",
] as const;

export function supportsWorlds(gameId: GameId): boolean {
	return (WORLD_GAMES as readonly GameId[]).includes(gameId);
}

const DOUBLE_DOT = /\.\./;

/** Whether `name` is a safe world directory name. */
export function isValidWorldName(name: string): boolean {
	return (
		WORLD_NAME_PATTERN.test(name) &&
		!DOUBLE_DOT.test(name) &&
		name.trim() === name
	);
}

export const WorldNameSchema = z
	.string()
	.max(WORLD_NAME_MAX_CHARS)
	.refine(isValidWorldName, {
		message:
			"World names use letters, digits, spaces, '.', '_' or '-' (max 64)",
	});

export const WorldLayoutSchema = z.enum([
	/** Java, dimensions inside the world dir (`DIM-1`, `DIM1`): vanilla, Fabric, Forge. */
	"java-vanilla",
	/** Java, Bukkit-style split dirs (`<name>_nether`, `<name>_the_end`): Paper, Purpur. */
	"java-split",
	/** Bedrock (`worlds/<name>` with `db/`). */
	"bedrock",
]);
export type WorldLayout = z.infer<typeof WorldLayoutSchema>;

export const WorldInfoSchema = z.object({
	/** The world `level-name` points at. */
	active: z.boolean(),
	/** Extra directories that belong to the world (split layout), relative to the data root. */
	dimensionPaths: z.array(z.string().max(4096)).max(8),
	layout: WorldLayoutSchema,
	/** mtime of `level.dat` (ms); null when unreadable. */
	modifiedAt: z.number().nullable(),
	name: WorldNameSchema,
	/** Path of the world root relative to the data root ("world", "worlds/Bedrock level"). */
	path: z.string().max(4096),
	/** Seed from `level.dat` when the agent could read it; null otherwise. */
	seed: z.string().max(WORLD_SEED_MAX_CHARS).nullable(),
	/** Total size including split dimension dirs; null until computed (du is lazy). */
	sizeBytes: z.number().nullable(),
});
export type WorldInfo = z.infer<typeof WorldInfoSchema>;

/** `world.list` result and `GET /worlds` body. */
export const WorldsResponseSchema = z.object({
	/** Name of the active world; null when `level-name` points at a missing dir (it is generated on start). */
	active: z.string().max(WORLD_NAME_MAX_CHARS).nullable(),
	layout: WorldLayoutSchema,
	worlds: z.array(WorldInfoSchema).max(MAX_WORLDS),
});
export type WorldsResponse = z.infer<typeof WorldsResponseSchema>;

// ---------------------------------------------------------------------------
// RPC params (agent) — results are WorldsResponse
// ---------------------------------------------------------------------------

/** `world.list`. */
export const WorldListParamsSchema = z.object({
	/** Compute `sizeBytes` (runs `du` under nice/ionice); default false. */
	sizes: z.boolean().default(false),
});

/** `world.activate`: point `level-name` at an existing world. The game must be stopped. */
export const WorldActivateParamsSchema = z.object({ name: WorldNameSchema });

/**
 * `world.reset`: delete a world (default: the active one) so the game
 * generates a new one on start; `seed` is written to `level-seed` (empty
 * string clears it). The game must be stopped.
 */
export const WorldResetParamsSchema = z.object({
	name: WorldNameSchema.optional(),
	seed: z.string().max(WORLD_SEED_MAX_CHARS).optional(),
});

/**
 * `world.import`: unpack/move `path` (relative to the data root) into a new
 * world `name` (must not exist; `already_exists` otherwise), converting the
 * layout to the server's. `activate` also points `level-name` at it.
 * The source archive/dir is deleted after a successful import.
 */
export const WorldImportParamsSchema = z.object({
	activate: z.boolean().default(false),
	name: WorldNameSchema,
	path: z.string().min(1).max(4096),
});

/** `world.delete`: remove a non-active world (and its split dimension dirs). */
export const WorldDeleteParamsSchema = z.object({ name: WorldNameSchema });

// ---------------------------------------------------------------------------
// REST inputs
// ---------------------------------------------------------------------------

const BackupFirst = z.boolean().default(true);

export const ActivateWorldInputSchema = z.object({
	backup: BackupFirst,
	name: WorldNameSchema,
});
export type ActivateWorldInput = z.input<typeof ActivateWorldInputSchema>;

export const ResetWorldInputSchema = z.object({
	backup: BackupFirst,
	/** Default: the active world. */
	name: WorldNameSchema.optional(),
	seed: z.string().max(WORLD_SEED_MAX_CHARS).optional(),
});
export type ResetWorldInput = z.input<typeof ResetWorldInputSchema>;

export const ImportWorldInputSchema = z.object({
	activate: z.boolean().default(true),
	backup: BackupFirst,
	name: WorldNameSchema,
	/** Uploaded archive or directory, relative to the data root. */
	path: z.string().trim().min(1).max(4096),
});
export type ImportWorldInput = z.input<typeof ImportWorldInputSchema>;

export const DownloadWorldResponseSchema = z.object({
	/** Archive path relative to the data root, for `GET /files/download?path=`. */
	path: z.string(),
});
export type DownloadWorldResponse = z.infer<typeof DownloadWorldResponseSchema>;
