import { z } from "zod";

/**
 * Minecraft Java software and version switcher (v4 F7). The control plane
 * proxies the upstream version APIs (cached {@link VERSION_CACHE_TTL_MS},
 * stale-while-error) so clients never call them directly:
 *
 *   GET  /api/catalog/minecraft/versions?type=PAPER&snapshots=false -> MinecraftVersionsResponse (public, Cache-Control 300 s)
 *   GET  /api/servers/:id/version                    -> ServerVersionDto          [settings]
 *   POST /api/servers/:id/version  ChangeVersionInput -> ChangeVersionResponse    [settings + power]
 *
 * Upstreams (verified 2026-10; the version scheme changed to `YY.N[.P]`
 * in 2026, e.g. "26.3", so compare with {@link compareMinecraftVersions},
 * never lexically):
 * - VANILLA: Mojang manifest {@link MOJANG_VERSION_MANIFEST_URL}
 *   (`latest.release`, `versions[{id, type: release|snapshot|old_beta|old_alpha, releaseTime}]`).
 * - PAPER: Fill v3 {@link PAPER_FILL_API} `/projects/paper` returns
 *   `versions: {"26.3": ["26.3", "26.3-rc-3"], "1.21": ["1.21.11", ...]}`;
 *   `/projects/paper/versions/<v>/builds/latest` has `channel` (STABLE,
 *   BETA, ALPHA). The old api.papermc.io v2 answers 410 "sunset".
 * - PURPUR: {@link PURPUR_API} `/purpur` -> `{versions: string[], metadata: {current}}` (oldest first).
 * - FABRIC: {@link FABRIC_META_API} `/versions/game` -> `[{version, stable}]` (newest first);
 *   loaders at `/versions/loader`.
 * - QUILT: {@link QUILT_META_API} `/versions/game` -> `[{version, stable}]`.
 * - FORGE: {@link FORGE_PROMOTIONS_URL} -> `promos{"<mc>-latest"|"<mc>-recommended": "<forge>"}`.
 * - NEOFORGE: {@link NEOFORGE_MAVEN_VERSIONS_URL} -> `versions[]`; "21.1.248" targets MC 1.21.1,
 *   "26.3.0.97" targets MC 26.3 (see {@link neoforgeMinecraftVersion}).
 *
 * Applying a version: an automatic local backup (`Before version change
 * <from> -> <to>`), then `PATCH variables { TYPE, VERSION }` with the
 * loader pin variables cleared ({@link LOADER_VERSION_VARIABLES}), then
 * `config.apply { restart: true }`. Downgrades (target older than the
 * last-run version, read from `level.dat` `Data.Version.Name` or the last
 * "Starting minecraft server version X" console line the control plane
 * stored) need `confirmDowngrade: true`: Minecraft cannot load worlds
 * saved by a newer version safely. Installed mods/plugins whose Modrinth
 * versions do not list the target game version are reported as
 * `incompatibleMods` (warning, not a block).
 */

export const MOJANG_VERSION_MANIFEST_URL =
	"https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
export const PAPER_FILL_API = "https://fill.papermc.io/v3";
export const PURPUR_API = "https://api.purpurmc.org/v2";
export const FABRIC_META_API = "https://meta.fabricmc.net/v2";
export const QUILT_META_API = "https://meta.quiltmc.org/v3";
export const FORGE_PROMOTIONS_URL =
	"https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json";
export const NEOFORGE_MAVEN_VERSIONS_URL =
	"https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge";

/** Upstream responses are cached this long (and served stale when upstream fails). */
export const VERSION_CACHE_TTL_MS = 60 * 60_000;
/** Max versions returned per type. */
export const MAX_VERSIONS = 500;
/**
 * Oldest release the catalog image runs: the pinned `itzg/minecraft-server`
 * ships a recent Java that cannot start older servers (they need the
 * `java8`/`java17` image tags). Older versions are listed with
 * `supported: false` and refused with `version_unsupported`.
 */
export const MIN_SUPPORTED_MINECRAFT_VERSION = "1.18";

/** `TYPE` values with a version list (matches the catalog's TYPE options except MODRINTH). */
export const MINECRAFT_SERVER_TYPES = [
	"VANILLA",
	"PAPER",
	"PURPUR",
	"FABRIC",
	"FORGE",
	"NEOFORGE",
	"QUILT",
] as const;
export const MinecraftServerTypeSchema = z.enum(MINECRAFT_SERVER_TYPES);
export type MinecraftServerType = z.infer<typeof MinecraftServerTypeSchema>;

/** itzg variables that pin a loader build; cleared on a version change. */
export const LOADER_VERSION_VARIABLES = [
	"FORGE_VERSION",
	"NEOFORGE_VERSION",
	"FABRIC_LOADER_VERSION",
	"QUILT_LOADER_VERSION",
	"PAPER_BUILD",
	"PURPUR_BUILD",
] as const;

/** Pre-2026 weekly snapshots ("24w14a") have no numeric order relative to releases. */
const WEEK_SNAPSHOT = /^\d{2}w\d{2}[a-z~]*$/i;
const VERSION_PART = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-_ ]?(.*))?$/;

interface ParsedVersion {
	numbers: [number, number, number];
	/** Pre-release suffix ("rc-3", "pre4", "snapshot-5"); "" for a release. */
	suffix: string;
}

function parseVersion(version: string): ParsedVersion | null {
	if (WEEK_SNAPSHOT.test(version.trim())) {
		return null;
	}
	const match = VERSION_PART.exec(version.trim());
	if (!match) {
		return null;
	}
	return {
		numbers: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
		suffix: (match[4] ?? "").toLowerCase(),
	};
}

/**
 * Compare two Minecraft versions numerically (`1.21.11` < `26.1` < `26.3`);
 * a pre-release sorts before its release (`26.3-rc-1` < `26.3`). Week
 * snapshots (`24w14a`) and unparseable ids compare equal to anything
 * (returns 0) so callers treat them as "unknown order".
 */
export function compareMinecraftVersions(a: string, b: string): number {
	const left = parseVersion(a);
	const right = parseVersion(b);
	if (!(left && right)) {
		return 0;
	}
	for (const [index, value] of left.numbers.entries()) {
		const diff = value - (right.numbers[index] ?? 0);
		if (diff !== 0) {
			return Math.sign(diff);
		}
	}
	if (left.suffix === right.suffix) {
		return 0;
	}
	if (left.suffix === "") {
		return 1;
	}
	if (right.suffix === "") {
		return -1;
	}
	return left.suffix.localeCompare(right.suffix, "en", { numeric: true });
}

/** True when moving from `from` to `to` is a downgrade (unknown order = false). */
export function isDowngrade(from: string | null, to: string): boolean {
	return from !== null && compareMinecraftVersions(to, from) < 0;
}

/** Whether the catalog image can run `version`. */
export function isSupportedMinecraftVersion(version: string): boolean {
	if (!parseVersion(version)) {
		return true;
	}
	return (
		compareMinecraftVersions(version, MIN_SUPPORTED_MINECRAFT_VERSION) >= 0
	);
}

const NEOFORGE_LEGACY = /^(\d+)\.(\d+)\.\d+/;
const NEOFORGE_YEARLY = /^(\d{2})\.(\d+)\.(\d+)\.\d+/;

/**
 * Minecraft version a NeoForge version targets: "21.1.248" -> "1.21.1",
 * "21.0.5" -> "1.21", "26.3.0.97" -> "26.3", "26.1.2.4" -> "26.1.2".
 * Null when unparseable.
 */
export function neoforgeMinecraftVersion(neoforge: string): string | null {
	const yearly = NEOFORGE_YEARLY.exec(neoforge);
	if (yearly && Number(yearly[1]) >= 25) {
		const patch = Number(yearly[3]);
		return patch === 0
			? `${yearly[1]}.${yearly[2]}`
			: `${yearly[1]}.${yearly[2]}.${patch}`;
	}
	const legacy = NEOFORGE_LEGACY.exec(neoforge);
	if (!legacy) {
		return null;
	}
	const minor = Number(legacy[2]);
	return minor === 0 ? `1.${legacy[1]}` : `1.${legacy[1]}.${minor}`;
}

export const VersionChannelSchema = z.enum(["release", "snapshot", "beta"]);
export type VersionChannel = z.infer<typeof VersionChannelSchema>;

export const MinecraftVersionSchema = z.object({
	channel: VersionChannelSchema,
	/** Pinned loader build for this game version when the upstream reports one (Forge recommended, Paper latest build). */
	loaderVersion: z.string().nullable(),
	/** ISO release time when the upstream has one (Mojang), else null. */
	releasedAt: z.string().nullable(),
	/** False below MIN_SUPPORTED_MINECRAFT_VERSION. */
	supported: z.boolean(),
	/** The value written to `VERSION`. */
	version: z.string(),
});
export type MinecraftVersion = z.infer<typeof MinecraftVersionSchema>;

export const MinecraftVersionsQuerySchema = z.object({
	snapshots: z
		.enum(["true", "false"])
		.default("false")
		.transform((value) => value === "true"),
	type: MinecraftServerTypeSchema,
});
export type MinecraftVersionsQuery = z.input<
	typeof MinecraftVersionsQuerySchema
>;

export const MinecraftVersionsResponseSchema = z.object({
	/** When the upstream list was fetched (ISO); stale responses keep the old time. */
	fetchedAt: z.string(),
	/** Newest stable version for the type. */
	latest: z.string().nullable(),
	stale: z.boolean(),
	type: MinecraftServerTypeSchema,
	/** Newest first. */
	versions: z.array(MinecraftVersionSchema).max(MAX_VERSIONS),
});
export type MinecraftVersionsResponse = z.infer<
	typeof MinecraftVersionsResponseSchema
>;

/** `GET /api/servers/:id/version`. */
export const ServerVersionDtoSchema = z.object({
	/** Configured `VERSION` variable ("LATEST", "SNAPSHOT" or exact). */
	configured: z.string(),
	/** Version the world was last saved with; null when unknown. */
	lastRunVersion: z.string().nullable(),
	/** Configured `TYPE`. */
	type: z.string(),
});
export type ServerVersionDto = z.infer<typeof ServerVersionDtoSchema>;

export const ChangeVersionInputSchema = z.object({
	/** Take a local backup first (default true). */
	backup: z.boolean().default(true),
	/** Required when the change is a downgrade (else 409 `downgrade_requires_confirmation`). */
	confirmDowngrade: z.boolean().default(false),
	type: MinecraftServerTypeSchema,
	/** Exact version, or "LATEST" / "SNAPSHOT". */
	version: z.string().trim().min(1).max(32),
});
export type ChangeVersionInput = z.input<typeof ChangeVersionInputSchema>;

export const ChangeVersionResponseSchema = z.object({
	/** Id of the safety backup; null when skipped. */
	backupId: z.string().nullable(),
	/** Installed mods/plugins that do not declare the target version (warning). */
	incompatibleMods: z.array(
		z.object({ fileName: z.string(), title: z.string() })
	),
	/** The game restarts with the new version. */
	restarting: z.boolean(),
});
export type ChangeVersionResponse = z.infer<typeof ChangeVersionResponseSchema>;
