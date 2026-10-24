import { z } from "zod";

/**
 * One-click modpacks (v4 F6), Minecraft Java only. Packs are installed by
 * the itzg image itself (no file-by-file installs): the control plane sets
 * the pack's startup variables ({@link modpackVariables}) after an
 * automatic backup, then reinstalls the container (`game.reinstall
 * {wipeData}`) so the image downloads the pack and its loader on start.
 *
 *   GET  /api/servers/:id/modpacks/search?source=&query=&offset=&limit= -> ModpackSearchResponse   [mods]
 *   GET  /api/servers/:id/modpacks/:source/:packId/versions           -> ModpackVersionsResponse [mods]
 *   POST /api/servers/:id/modpacks/preflight  InstallModpackInput     -> ModpackPreflight        [mods]
 *   POST /api/servers/:id/modpacks/install    InstallModpackInput     -> InstallModpackResponse  [mods + power]
 *
 * Sources (verified 2026-10):
 * - modrinth: `GET https://api.modrinth.com/v2/search?facets=[["project_type:modpack"]]`,
 *   versions at `/v2/project/<id>/version`. itzg: `TYPE=MODRINTH`,
 *   `MODRINTH_MODPACK=<slug|id>`, `MODRINTH_VERSION=<version id>`.
 * - curseforge (only when the API server has `CF_API_KEY`; hidden
 *   otherwise): base {@link CURSEFORGE_API_BASE}, header `x-api-key`
 *   (403 "API Key missing or invalid" without it). Search
 *   `GET /mods/search?gameId=432&classId=4471&searchFilter=<q>&sortField=2&sortOrder=desc&index=<offset>&pageSize=<<=50>`,
 *   pack `GET /mods/<modId>`, files `GET /mods/<modId>/files?pageSize=50`
 *   (`serverPackFileId`, `gameVersions`, `fileDate`). itzg:
 *   `TYPE=AUTO_CURSEFORGE`, `CF_SLUG=<slug>`, `CF_FILE_ID=<file id>`
 *   (optional; empty = newest). The key is used ONLY by the control plane's
 *   search proxy and is never put in the container env, where mod code
 *   could read it: the itzg image (Java 17+) ships its own CurseForge key
 *   for the download.
 * - ftb: base {@link FTB_API_BASE}. Search
 *   `GET /modpack/search/<limit>?term=<q>` -> `{packs: number[], curseforge: number[]}`
 *   (ids only; details per id), pack `GET /modpack/<id>` -> `{id, name, synopsis,
 *   art[{type:"square", url}], installs, versions[{id, name, type, updated,
 *   specs{minimum, recommended} (MB), targets[{name: "minecraft"|"neoforge"|"forge"|"fabric", version, type}]}]}`.
 *   itzg: `TYPE=FTBA`, `FTB_MODPACK_ID`, `FTB_MODPACK_VERSION_ID` (optional).
 *   FTBA needs an Ubuntu/Hotspot image variant, which the catalog image is.
 *
 * Preflight compares the pack's memory needs (FTB `specs`, else
 * {@link DEFAULT_MODPACK_MIN_MEMORY_MB}) with `gameMemoryMb(plan)` and its
 * download size (when known) times {@link MODPACK_DISK_FACTOR} with the free
 * disk; `ok: false` blocks the install unless `force: true` (memory only;
 * disk is always enforced).
 */

export const CURSEFORGE_API_BASE = "https://api.curseforge.com/v1";
export const CURSEFORGE_API_KEY_HEADER = "x-api-key";
export const CURSEFORGE_MINECRAFT_GAME_ID = 432;
/** CurseForge class ids for Minecraft. */
export const CURSEFORGE_CLASS_IDS = {
	bukkitPlugins: 5,
	modpacks: 4471,
	mods: 6,
} as const;
/** CurseForge `sortField` 2 = popularity. */
export const CURSEFORGE_SORT_POPULARITY = 2;
export const FTB_API_BASE = "https://api.feed-the-beast.com/v1/modpacks/public";
export const MODRINTH_MODPACK_FACET = "project_type:modpack";

/** Search results are cached this long (LRU, per source + query). */
export const MODPACK_SEARCH_CACHE_TTL_MS = 10 * 60_000;
export const MODPACK_SEARCH_CACHE_MAX_ENTRIES = 500;
/** Memory assumed when the source does not say (Modrinth, CurseForge). */
export const DEFAULT_MODPACK_MIN_MEMORY_MB = 4096;
/** Free disk needed: download size times this (extracted mods, libraries, world). */
export const MODPACK_DISK_FACTOR = 3;

export const ModpackSourceSchema = z.enum(["modrinth", "curseforge", "ftb"]);
export type ModpackSource = z.infer<typeof ModpackSourceSchema>;

/** itzg `TYPE` of each source. */
export const MODPACK_SERVER_TYPES: Record<ModpackSource, string> = {
	curseforge: "AUTO_CURSEFORGE",
	ftb: "FTBA",
	modrinth: "MODRINTH",
};

/** Every startup variable a modpack install may set (all cleared first). */
export const MODPACK_VARIABLE_KEYS = [
	"MODRINTH_MODPACK",
	"MODRINTH_VERSION",
	"CF_SLUG",
	"CF_FILE_ID",
	"FTB_MODPACK_ID",
	"FTB_MODPACK_VERSION_ID",
] as const;
export type ModpackVariableKey = (typeof MODPACK_VARIABLE_KEYS)[number];

/** A selected pack (and optional version) of one source. */
export interface ModpackSelection {
	/** Modrinth slug/id, CurseForge slug, FTB numeric id (as string). */
	packId: string;
	source: ModpackSource;
	/** Modrinth version id, CurseForge file id, FTB version id; null = newest. */
	versionId: string | null;
}

/**
 * Startup variables for a pack: `TYPE` plus every {@link MODPACK_VARIABLE_KEYS}
 * entry (unused ones set to "" so a previous pack's values are cleared).
 */
export function modpackVariables(
	selection: ModpackSelection
): Record<"TYPE" | ModpackVariableKey, string> {
	const variables: Record<"TYPE" | ModpackVariableKey, string> = {
		CF_FILE_ID: "",
		CF_SLUG: "",
		FTB_MODPACK_ID: "",
		FTB_MODPACK_VERSION_ID: "",
		MODRINTH_MODPACK: "",
		MODRINTH_VERSION: "",
		TYPE: MODPACK_SERVER_TYPES[selection.source],
	};
	const version = selection.versionId ?? "";
	switch (selection.source) {
		case "modrinth":
			variables.MODRINTH_MODPACK = selection.packId;
			variables.MODRINTH_VERSION = version;
			break;
		case "curseforge":
			variables.CF_SLUG = selection.packId;
			variables.CF_FILE_ID = version;
			break;
		case "ftb":
			variables.FTB_MODPACK_ID = selection.packId;
			variables.FTB_MODPACK_VERSION_ID = version;
			break;
		default:
			break;
	}
	return variables;
}

const NUMERIC_ID = /^\d{1,10}$/;
const SLUG_ID = /^[\w.-]{1,100}$/;

/** Whether `packId` has the right shape for its source. */
export function isValidModpackId(
	source: ModpackSource,
	packId: string
): boolean {
	return source === "ftb" ? NUMERIC_ID.test(packId) : SLUG_ID.test(packId);
}

export const ModpackSearchQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(50).default(20),
	offset: z.coerce.number().int().min(0).max(10_000).default(0),
	query: z.string().trim().max(100).default(""),
	source: ModpackSourceSchema.default("modrinth"),
});
export type ModpackSearchQuery = z.input<typeof ModpackSearchQuerySchema>;

/** Unified search hit across sources. */
export const ModpackHitSchema = z.object({
	author: z.string(),
	description: z.string(),
	downloads: z.number(),
	/** Minecraft versions the pack supports (newest first; may be empty). */
	gameVersions: z.array(z.string()),
	iconUrl: z.string().nullable(),
	/** Loaders ("fabric", "forge", "neoforge", "quilt"). */
	loaders: z.array(z.string()),
	/** Minimum memory in MB when the source states it (FTB), else null. */
	minMemoryMb: z.number().int().nullable(),
	/** Value for `InstallModpackInput.packId`. */
	packId: z.string(),
	/** Project page on the source's website. */
	pageUrl: z.string(),
	slug: z.string(),
	source: ModpackSourceSchema,
	title: z.string(),
	updatedAt: z.string().nullable(),
});
export type ModpackHit = z.infer<typeof ModpackHitSchema>;

export const ModpackSearchResponseSchema = z.object({
	hits: z.array(ModpackHitSchema),
	limit: z.number(),
	offset: z.number(),
	source: ModpackSourceSchema,
	totalHits: z.number(),
});
export type ModpackSearchResponse = z.infer<typeof ModpackSearchResponseSchema>;

export const ModpackVersionSchema = z.object({
	gameVersion: z.string().nullable(),
	/** Value for `InstallModpackInput.versionId`. */
	id: z.string(),
	loader: z.string().nullable(),
	minMemoryMb: z.number().int().nullable(),
	name: z.string(),
	publishedAt: z.string().nullable(),
	recommendedMemoryMb: z.number().int().nullable(),
	/** Download size in bytes when known (preflight disk check). */
	sizeBytes: z.number().nullable(),
	type: z.enum(["release", "beta", "alpha"]),
});
export type ModpackVersion = z.infer<typeof ModpackVersionSchema>;

export const ModpackVersionsResponseSchema = z.object({
	versions: z.array(ModpackVersionSchema),
});
export type ModpackVersionsResponse = z.infer<
	typeof ModpackVersionsResponseSchema
>;

export const InstallModpackInputSchema = z
	.object({
		/** Take a local backup first (default true). */
		backup: z.boolean().default(true),
		/** Install even if preflight memory check fails (disk is always enforced). */
		force: z.boolean().default(false),
		packId: z.string().trim().min(1).max(100),
		source: ModpackSourceSchema,
		/** Omit for the newest version. */
		versionId: z.string().trim().min(1).max(64).optional(),
		/** Delete the data dir before installing (worlds included; the backup is kept). */
		wipeData: z.boolean().default(false),
	})
	.refine((input) => isValidModpackId(input.source, input.packId), {
		message: "Invalid pack id for this source",
		path: ["packId"],
	});
export type InstallModpackInput = z.input<typeof InstallModpackInputSchema>;

export const ModpackPreflightSchema = z.object({
	disk: z.object({
		freeBytes: z.number().nullable(),
		ok: z.boolean(),
		requiredBytes: z.number().nullable(),
	}),
	memory: z.object({
		availableMb: z.number().int(),
		ok: z.boolean(),
		recommendedMb: z.number().int().nullable(),
		requiredMb: z.number().int(),
		/** Cheapest plan that fits `recommendedMb ?? requiredMb` for this game and location; null when none or the current plan fits. */
		suggestedPlanId: z.string().nullable(),
	}),
	ok: z.boolean(),
	version: ModpackVersionSchema.nullable(),
	warnings: z.array(z.string()),
});
export type ModpackPreflight = z.infer<typeof ModpackPreflightSchema>;

export const InstallModpackResponseSchema = z.object({
	backupId: z.string().nullable(),
	preflight: ModpackPreflightSchema,
	/** The variables written (for the activity log and the UI). */
	variables: z.record(z.string(), z.string()),
});
export type InstallModpackResponse = z.infer<
	typeof InstallModpackResponseSchema
>;
