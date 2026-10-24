import { z } from "zod";

import type { GameId } from "./games";

/**
 * Mods & plugins (F4), Minecraft Java only. The control plane proxies the
 * Modrinth API v2 (https://api.modrinth.com/v2, docs https://docs.modrinth.com)
 * so clients never talk to Modrinth directly and every install URL is
 * validated server-side; the file itself is downloaded by the agent with
 * `fs.pull` straight onto the VM.
 *
 * Modpacks are not installed file-by-file: they use itzg's native support
 * (`TYPE=MODRINTH` + `MODRINTH_MODPACK=<slug|id|url>`), surfaced as startup
 * variables. Steam Workshop for CS2/TF2 is likewise startup variables
 * (see the `workshop` variable group in games.ts).
 */

export const MODRINTH_API_BASE = "https://api.modrinth.com/v2";
/** Only files from these hosts may be installed (exact hostname match, https only). */
export const MODRINTH_DOWNLOAD_HOSTS = ["cdn.modrinth.com"] as const;
/** Max size of a single mod/plugin file accepted for install. */
export const MAX_MOD_FILE_BYTES = 512 * 1024 * 1024;
const DISABLED_SUFFIX = /\.disabled$/;
const JAR_FILE = /^[\w.+-]{1,200}\.jar$/;

/**
 * Plugin/mod sources (v4 F6). Modrinth serves mods and plugins; Hangar
 * (PaperMC) and Spiget (SpigotMC mirror) serve Bukkit-family plugins only,
 * so they are offered for `kind: "plugin"` targets ({@link pluginSourcesFor}).
 *
 * - hangar: {@link HANGAR_API_BASE}. Search `GET /projects?q=&limit=&offset=&platform=PAPER&sort=-downloads`
 *   -> `{pagination{count,limit,offset}, result[{id, name, namespace{owner, slug},
 *   stats{downloads}, description, lastUpdated, avatarUrl}]}`; versions
 *   `GET /projects/<owner>/<slug>/versions?platform=PAPER&platformVersion=<mc>&limit=`
 *   -> `result[{name, createdAt, platformDependencies{PAPER: string[]},
 *   downloads{PAPER{downloadUrl, externalUrl, fileInfo{name, sizeBytes, sha256Hash}}}}]`.
 *   `projectId` = `<owner>/<slug>`. Versions with only an `externalUrl` are not installable.
 * - spiget: {@link SPIGET_API_BASE} (send a descriptive `User-Agent`).
 *   Search `GET /search/resources/<q>?size=&page=&sort=-downloads&fields=id,name,tag,downloads,premium,external,file,testedVersions,updateDate,icon`;
 *   versions `GET /resources/<id>/versions?size=&sort=-releaseDate`;
 *   download `GET /resources/<id>/download` answers 302 to
 *   `https://cdn.spiget.org/file/spiget-resources/<id>.jar` (the control
 *   plane resolves the redirect itself and passes the CDN URL to `fs.pull`).
 *   Spiget only serves the latest file; `premium` or `external` resources
 *   are not installable. No hashes are published (sha fields are "").
 */
export const PluginSourceSchema = z.enum(["modrinth", "hangar", "spiget"]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;

export const HANGAR_API_BASE = "https://hangar.papermc.io/api/v1";
export const SPIGET_API_BASE = "https://api.spiget.org/v2";

/** `fs.pull` download hosts per source (exact hostname, https, default port). */
export const PLUGIN_DOWNLOAD_HOSTS: Record<PluginSource, readonly string[]> = {
	hangar: ["hangarcdn.papermc.io"],
	modrinth: MODRINTH_DOWNLOAD_HOSTS,
	spiget: ["cdn.spiget.org"],
};

/** Sources offered for a target (Hangar/Spiget only for plugin servers). */
export function pluginSourcesFor(
	target: Pick<ModTarget, "kind">
): PluginSource[] {
	return target.kind === "plugin"
		? ["modrinth", "hangar", "spiget"]
		: ["modrinth"];
}

/**
 * Whether a URL may be passed to `fs.pull` for a mod/plugin install from
 * `source` (default modrinth, the only pre-v4 source).
 */
export function isAllowedModDownloadUrl(
	url: string,
	source: PluginSource = "modrinth"
): boolean {
	try {
		const parsed = new URL(url);
		return (
			parsed.protocol === "https:" &&
			parsed.port === "" &&
			parsed.username === "" &&
			parsed.password === "" &&
			PLUGIN_DOWNLOAD_HOSTS[source].includes(parsed.hostname)
		);
	} catch {
		return false;
	}
}

/** Safe jar file name (no path separators, `.jar` suffix). */
export function isSafeJarName(name: string): boolean {
	return JAR_FILE.test(name) && !name.startsWith(".");
}

export const ModKindSchema = z.enum(["plugin", "mod"]);
export type ModKind = z.infer<typeof ModKindSchema>;

/** What the server can load, derived from its startup variables. */
export const ModTargetSchema = z.object({
	/** Directory (relative to the data root) jars are installed into. */
	directory: z.enum(["plugins", "mods"]),
	/** Exact Minecraft version to filter by; null = no version filter (SNAPSHOT / unknown). */
	gameVersion: z.string().nullable(),
	kind: ModKindSchema,
	/** Modrinth loader categories accepted (OR), most specific first. */
	loaders: z.array(z.string()).min(1),
	/** The `TYPE` startup variable it was derived from. */
	serverType: z.string(),
});
export type ModTarget = z.infer<typeof ModTargetSchema>;

const LOADERS_BY_TYPE: Record<
	string,
	{ directory: ModTarget["directory"]; kind: ModKind; loaders: string[] }
> = {
	FABRIC: { directory: "mods", kind: "mod", loaders: ["fabric"] },
	FORGE: { directory: "mods", kind: "mod", loaders: ["forge"] },
	NEOFORGE: { directory: "mods", kind: "mod", loaders: ["neoforge"] },
	PAPER: {
		directory: "plugins",
		kind: "plugin",
		loaders: ["paper", "spigot", "bukkit"],
	},
	PURPUR: {
		directory: "plugins",
		kind: "plugin",
		loaders: ["purpur", "paper", "spigot", "bukkit"],
	},
	QUILT: { directory: "mods", kind: "mod", loaders: ["quilt", "fabric"] },
};

const EXACT_VERSION = /^\d+\.\d+(\.\d+)?$/;

/**
 * Derive the mod target of a Minecraft Java server from its effective
 * variables (`TYPE`, `VERSION`). Returns null when the server cannot load
 * individually installed mods/plugins (VANILLA, MODRINTH modpacks, other
 * games). `latestRelease` resolves `VERSION=LATEST` (the control plane
 * passes Modrinth's newest `release` game version from /v2/tag/game_version,
 * which is what itzg resolves LATEST to).
 */
export function modTargetFor(
	gameId: GameId,
	variables: Partial<Record<string, string>>,
	latestRelease: string | null = null
): ModTarget | null {
	if (gameId !== "minecraft-java") {
		return null;
	}
	const serverType = (variables.TYPE ?? "PAPER").toUpperCase();
	const entry = LOADERS_BY_TYPE[serverType];
	if (!entry) {
		return null;
	}
	const version = (variables.VERSION ?? "LATEST").trim().toUpperCase();
	let gameVersion: string | null = null;
	if (EXACT_VERSION.test(version)) {
		gameVersion = version;
	} else if (version === "LATEST") {
		gameVersion = latestRelease;
	}
	return { ...entry, gameVersion, serverType };
}

/**
 * Modrinth search `facets` for a target: AND of OR-groups, JSON encoded in
 * the `facets` query parameter, e.g.
 * `[["categories:paper","categories:spigot"],["versions:1.21.4"],["project_type:plugin"],["server_side:required","server_side:optional"]]`.
 */
export function modrinthFacets(target: ModTarget): string[][] {
	const facets: string[][] = [
		target.loaders.map((loader) => `categories:${loader}`),
		[`project_type:${target.kind}`],
		["server_side:required", "server_side:optional"],
	];
	if (target.gameVersion) {
		facets.push([`versions:${target.gameVersion}`]);
	}
	return facets;
}

export const ModSortSchema = z.enum([
	"relevance",
	"downloads",
	"follows",
	"newest",
	"updated",
]);
export type ModSort = z.infer<typeof ModSortSchema>;

export const ModSearchQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(50).default(20),
	offset: z.coerce.number().int().min(0).max(10_000).default(0),
	query: z.string().trim().max(100).default(""),
	sort: ModSortSchema.default("relevance"),
	/** v4 F6: plugin source (default modrinth). Hangar/Spiget need a plugin target (else 400). */
	source: PluginSourceSchema.default("modrinth"),
});
export type ModSearchQuery = z.input<typeof ModSearchQuerySchema>;

export const ModSearchHitSchema = z.object({
	author: z.string(),
	categories: z.array(z.string()),
	dateModified: z.string(),
	description: z.string(),
	downloads: z.number(),
	follows: z.number(),
	iconUrl: z.string().nullable(),
	projectId: z.string(),
	projectType: z.string(),
	slug: z.string(),
	/** v4: where the hit comes from (absent = modrinth). `projectId` is `<owner>/<slug>` for hangar, the numeric id for spiget. */
	source: PluginSourceSchema.optional(),
	title: z.string(),
});
export type ModSearchHit = z.infer<typeof ModSearchHitSchema>;

export const ModSearchResponseSchema = z.object({
	hits: z.array(ModSearchHitSchema),
	limit: z.number(),
	offset: z.number(),
	target: ModTargetSchema,
	totalHits: z.number(),
});
export type ModSearchResponse = z.infer<typeof ModSearchResponseSchema>;

export const ModFileSchema = z.object({
	filename: z.string(),
	primary: z.boolean(),
	/** "" when the source publishes no sha1 (hangar, spiget). */
	sha1: z.string(),
	/** v4: hangar publishes sha256 only. */
	sha256: z.string().optional(),
	/** "" when the source publishes no sha512 (hangar, spiget). */
	sha512: z.string(),
	size: z.number(),
	url: z.string(),
});
export type ModFile = z.infer<typeof ModFileSchema>;

export const ModVersionSchema = z.object({
	datePublished: z.string(),
	dependencies: z.array(
		z.object({
			dependencyType: z.enum([
				"required",
				"optional",
				"incompatible",
				"embedded",
			]),
			projectId: z.string().nullable(),
			versionId: z.string().nullable(),
		})
	),
	downloads: z.number(),
	files: z.array(ModFileSchema),
	gameVersions: z.array(z.string()),
	id: z.string(),
	loaders: z.array(z.string()),
	name: z.string(),
	projectId: z.string(),
	versionNumber: z.string(),
	versionType: z.enum(["release", "beta", "alpha"]),
});
export type ModVersion = z.infer<typeof ModVersionSchema>;

export const ModVersionsResponseSchema = z.object({
	versions: z.array(ModVersionSchema),
});
export type ModVersionsResponse = z.infer<typeof ModVersionsResponseSchema>;

/** Primary file of a version (Modrinth marks one `primary`; else the first). */
export function primaryModFile(version: ModVersion): ModFile | null {
	return version.files.find((file) => file.primary) ?? version.files[0] ?? null;
}

export const InstallModInputSchema = z.object({
	projectId: z.string().trim().min(1).max(128),
	/** v4 F6: default modrinth. */
	source: PluginSourceSchema.default("modrinth"),
	/** Omit to install the newest version compatible with the target. */
	versionId: z.string().trim().min(1).max(64).optional(),
});
export type InstallModInput = z.input<typeof InstallModInputSchema>;

export const InstalledModSchema = z.object({
	/** `.jar.disabled` files are listed as disabled. */
	disabled: z.boolean(),
	fileName: z.string(),
	modifiedAt: z.number(),
	/** Known when installed through the panel (matched by sha1 / install record). */
	modrinth: z
		.object({
			projectId: z.string(),
			title: z.string(),
			versionId: z.string(),
			versionNumber: z.string(),
		})
		.nullable(),
	/** Relative to the data root, e.g. "plugins/worldedit-bukkit-7.4.6.jar". */
	path: z.string(),
	sizeBytes: z.number(),
	/** v4 F6: install record of any source (modrinth installs fill `modrinth` too). */
	source: z
		.object({
			kind: PluginSourceSchema,
			projectId: z.string(),
			title: z.string(),
			versionId: z.string(),
			versionNumber: z.string(),
		})
		.nullable()
		.optional(),
});
export type InstalledMod = z.infer<typeof InstalledModSchema>;

export const InstalledModsResponseSchema = z.object({
	mods: z.array(InstalledModSchema),
	/** Human readable reason when `target` is null. */
	reason: z.string().nullable(),
	/** Null when the server cannot load mods (see `reason`). */
	target: ModTargetSchema.nullable(),
});
export type InstalledModsResponse = z.infer<typeof InstalledModsResponseSchema>;

export const InstallModResponseSchema = z.object({
	mod: InstalledModSchema,
	/** True when the game must be restarted to load it (always, for jars). */
	restartRequired: z.boolean(),
});
export type InstallModResponse = z.infer<typeof InstallModResponseSchema>;

export const RemoveModInputSchema = z.object({
	fileName: z
		.string()
		.refine(
			(name) =>
				isSafeJarName(name) || isSafeJarName(name.replace(DISABLED_SUFFIX, "")),
			{ message: "Invalid jar file name" }
		),
});
export type RemoveModInput = z.infer<typeof RemoveModInputSchema>;
