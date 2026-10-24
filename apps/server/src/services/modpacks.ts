import { GAMES } from "@alchemy/shared/games";
import {
	CURSEFORGE_API_BASE,
	CURSEFORGE_API_KEY_HEADER,
	CURSEFORGE_CLASS_IDS,
	CURSEFORGE_MINECRAFT_GAME_ID,
	CURSEFORGE_SORT_POPULARITY,
	DEFAULT_MODPACK_MIN_MEMORY_MB,
	FTB_API_BASE,
	isValidModpackId,
	MODPACK_DISK_FACTOR,
	MODPACK_SEARCH_CACHE_MAX_ENTRIES,
	MODPACK_SEARCH_CACHE_TTL_MS,
	MODRINTH_MODPACK_FACET,
	type ModpackHit,
	type ModpackPreflight,
	type ModpackSearchQuery,
	ModpackSearchQuerySchema,
	type ModpackSearchResponse,
	type ModpackSource,
	type ModpackVersion,
} from "@alchemy/shared/modpacks";
import { MODRINTH_API_BASE } from "@alchemy/shared/mods";
import {
	gameMemoryMb,
	type LocationId,
	PLAN_LIST,
	PLANS,
	type PlanId,
	planAvailableIn,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { z } from "zod";

import { conflict, notFound } from "../lib/errors";
import { JsonClient } from "../lib/json-client";

const LOADERS = new Set(["fabric", "forge", "neoforge", "quilt"]);
const VERSIONS_TTL_MS = 10 * 60_000;
const MAX_VERSIONS = 100;
const MIB = 1024 * 1024;
const GAME_VERSION = /^\d+\.\d+/;

const ModrinthSearch = z.object({
	hits: z.array(
		z.object({
			author: z.string().default(""),
			categories: z.array(z.string()).default([]),
			date_modified: z.string().nullable().optional(),
			description: z.string().default(""),
			downloads: z.number().default(0),
			icon_url: z.string().nullable().optional(),
			project_id: z.string(),
			slug: z.string(),
			title: z.string(),
			versions: z.array(z.string()).default([]),
		})
	),
	total_hits: z.number().default(0),
});
const ModrinthVersions = z.array(
	z.object({
		date_published: z.string().nullable().optional(),
		files: z
			.array(
				z.object({
					primary: z.boolean().default(false),
					size: z.number().default(0),
				})
			)
			.default([]),
		game_versions: z.array(z.string()).default([]),
		id: z.string(),
		loaders: z.array(z.string()).default([]),
		name: z.string().default(""),
		version_number: z.string().default(""),
		version_type: z.string().default("release"),
	})
);
const CurseForgeMod = z.object({
	authors: z.array(z.object({ name: z.string() })).default([]),
	dateModified: z.string().nullable().optional(),
	downloadCount: z.number().default(0),
	id: z.number(),
	latestFilesIndexes: z
		.array(
			z.object({
				gameVersion: z.string(),
				modLoader: z.number().nullable().optional(),
			})
		)
		.default([]),
	links: z
		.object({ websiteUrl: z.string().nullable().optional() })
		.partial()
		.default({}),
	logo: z
		.object({ thumbnailUrl: z.string().nullable().optional() })
		.nullable()
		.optional(),
	name: z.string(),
	slug: z.string(),
	summary: z.string().default(""),
});
const CurseForgeSearch = z.object({
	data: z.array(CurseForgeMod),
	pagination: z
		.object({ totalCount: z.number().default(0) })
		.partial()
		.default({}),
});
const CurseForgeFiles = z.object({
	data: z.array(
		z.object({
			displayName: z.string().default(""),
			fileDate: z.string().nullable().optional(),
			fileLength: z.number().nullable().optional(),
			gameVersions: z.array(z.string()).default([]),
			id: z.number(),
			releaseType: z.number().default(1),
		})
	),
});
const FtbSearch = z.object({ packs: z.array(z.number()).default([]) });
const FtbPack = z.object({
	art: z.array(z.object({ type: z.string(), url: z.string() })).default([]),
	authors: z.array(z.object({ name: z.string() })).default([]),
	id: z.number(),
	installs: z.number().default(0),
	name: z.string(),
	synopsis: z.string().default(""),
	updated: z.number().nullable().optional(),
	versions: z
		.array(
			z.object({
				id: z.number(),
				name: z.string().default(""),
				specs: z
					.object({
						minimum: z.number().optional(),
						recommended: z.number().optional(),
					})
					.partial()
					.nullable()
					.optional(),
				targets: z
					.array(z.object({ name: z.string(), version: z.string() }))
					.default([]),
				type: z.string().default("release"),
				updated: z.number().nullable().optional(),
			})
		)
		.default([]),
});
type FtbPackT = z.infer<typeof FtbPack>;

/** CurseForge `modLoader` ids. */
const CF_LOADERS: Record<number, string> = {
	1: "forge",
	4: "fabric",
	5: "quilt",
	6: "neoforge",
};
const CF_RELEASE: Record<number, ModpackVersion["type"]> = {
	1: "release",
	2: "beta",
	3: "alpha",
};

function releaseType(raw: string): ModpackVersion["type"] {
	const lower = raw.toLowerCase();
	if (lower === "beta" || lower === "alpha") {
		return lower;
	}
	return "release";
}

const isoFromSeconds = (seconds: number | null | undefined): string | null =>
	seconds ? new Date(seconds * 1000).toISOString() : null;

export const curseforgeDisabled = () =>
	conflict(
		"CurseForge is not available on this platform",
		"curseforge_disabled"
	);

/** One-click modpack sources (v4 F6): Modrinth, CurseForge (key on the control plane only), FTB. */
export class ModpackService {
	private readonly modrinth: JsonClient;
	private readonly curseforge: JsonClient | null;
	private readonly ftb: JsonClient;

	constructor(options: {
		curseforgeApiKey: string | null;
		fetch?: typeof fetch;
		userAgent: string;
	}) {
		const common = {
			cacheEntries: MODPACK_SEARCH_CACHE_MAX_ENTRIES,
			fetch: options.fetch,
			headers: { "User-Agent": options.userAgent },
		};
		this.modrinth = new JsonClient({
			...common,
			baseUrl: MODRINTH_API_BASE,
			name: "modrinth",
		});
		this.ftb = new JsonClient({
			...common,
			baseUrl: FTB_API_BASE,
			name: "ftb",
		});
		this.curseforge = options.curseforgeApiKey
			? new JsonClient({
					...common,
					baseUrl: CURSEFORGE_API_BASE,
					headers: {
						...common.headers,
						[CURSEFORGE_API_KEY_HEADER]: options.curseforgeApiKey,
					},
					name: "curseforge",
				})
			: null;
	}

	get curseforgeEnabled(): boolean {
		return this.curseforge !== null;
	}

	private requireCurseforge(): JsonClient {
		if (!this.curseforge) {
			throw curseforgeDisabled();
		}
		return this.curseforge;
	}

	async search(raw: ModpackSearchQuery): Promise<ModpackSearchResponse> {
		const query = ModpackSearchQuerySchema.parse(raw);
		const ttl = MODPACK_SEARCH_CACHE_TTL_MS;
		let hits: ModpackHit[] = [];
		let totalHits = 0;
		if (query.source === "modrinth") {
			const params = new URLSearchParams({
				facets: JSON.stringify([[MODRINTH_MODPACK_FACET]]),
				index: query.query ? "relevance" : "downloads",
				limit: String(query.limit),
				offset: String(query.offset),
			});
			if (query.query) {
				params.set("query", query.query);
			}
			const result = await this.modrinth.get(
				`/search?${params}`,
				ModrinthSearch,
				ttl
			);
			totalHits = result.total_hits;
			hits = result.hits.map((hit) => ({
				author: hit.author,
				description: hit.description,
				downloads: hit.downloads,
				gameVersions: [...hit.versions].reverse(),
				iconUrl: hit.icon_url || null,
				loaders: hit.categories.filter((c) => LOADERS.has(c)),
				minMemoryMb: null,
				packId: hit.slug,
				pageUrl: `https://modrinth.com/modpack/${hit.slug}`,
				slug: hit.slug,
				source: "modrinth",
				title: hit.title,
				updatedAt: hit.date_modified ?? null,
			}));
		} else if (query.source === "curseforge") {
			const params = new URLSearchParams({
				classId: String(CURSEFORGE_CLASS_IDS.modpacks),
				gameId: String(CURSEFORGE_MINECRAFT_GAME_ID),
				index: String(query.offset),
				pageSize: String(query.limit),
				searchFilter: query.query,
				sortField: String(CURSEFORGE_SORT_POPULARITY),
				sortOrder: "desc",
			});
			const result = await this.requireCurseforge().get(
				`/mods/search?${params}`,
				CurseForgeSearch,
				ttl
			);
			totalHits = result.pagination.totalCount ?? result.data.length;
			hits = result.data.map((mod) => ({
				author: mod.authors[0]?.name ?? "",
				description: mod.summary,
				downloads: mod.downloadCount,
				gameVersions: [
					...new Set(mod.latestFilesIndexes.map((f) => f.gameVersion)),
				],
				iconUrl: mod.logo?.thumbnailUrl ?? null,
				loaders: [
					...new Set(
						mod.latestFilesIndexes
							.map((f) => (f.modLoader ? CF_LOADERS[f.modLoader] : undefined))
							.filter((loader): loader is string => Boolean(loader))
					),
				],
				minMemoryMb: null,
				packId: mod.slug,
				pageUrl:
					mod.links.websiteUrl ??
					`https://www.curseforge.com/minecraft/modpacks/${mod.slug}`,
				slug: mod.slug,
				source: "curseforge",
				title: mod.name,
				updatedAt: mod.dateModified ?? null,
			}));
		} else {
			const term = encodeURIComponent(query.query);
			const window = Math.min(100, query.offset + query.limit);
			const result = await this.ftb.get(
				`/modpack/search/${window}?term=${term}`,
				FtbSearch,
				ttl
			);
			totalHits = result.packs.length;
			const ids = result.packs.slice(query.offset, query.offset + query.limit);
			const packs = await Promise.all(
				ids.map((id) => this.ftbPack(String(id)).catch(() => null))
			);
			hits = packs
				.filter((pack): pack is FtbPackT => pack !== null)
				.map(ftbHit);
		}
		return {
			hits,
			limit: query.limit,
			offset: query.offset,
			source: query.source,
			totalHits,
		};
	}

	private ftbPack(packId: string): Promise<FtbPackT> {
		return this.ftb.get(
			`/modpack/${encodeURIComponent(packId)}`,
			FtbPack,
			VERSIONS_TTL_MS
		);
	}

	private async curseforgeModId(slug: string): Promise<number> {
		const params = new URLSearchParams({
			classId: String(CURSEFORGE_CLASS_IDS.modpacks),
			gameId: String(CURSEFORGE_MINECRAFT_GAME_ID),
			slug,
		});
		const result = await this.requireCurseforge().get(
			`/mods/search?${params}`,
			CurseForgeSearch,
			VERSIONS_TTL_MS
		);
		const mod =
			result.data.find((entry) => entry.slug === slug) ?? result.data[0];
		if (!mod) {
			throw notFound("Unknown CurseForge modpack");
		}
		return mod.id;
	}

	async versions(
		source: ModpackSource,
		packId: string
	): Promise<ModpackVersion[]> {
		if (!isValidModpackId(source, packId)) {
			throw notFound("Unknown modpack");
		}
		if (source === "modrinth") {
			const raw = await this.modrinth.get(
				`/project/${encodeURIComponent(packId)}/version?include_changelog=false`,
				ModrinthVersions,
				VERSIONS_TTL_MS
			);
			return raw.slice(0, MAX_VERSIONS).map((version) => {
				const file = version.files.find((f) => f.primary) ?? version.files[0];
				return {
					gameVersion: version.game_versions.at(-1) ?? null,
					id: version.id,
					loader: version.loaders[0] ?? null,
					minMemoryMb: null,
					name: version.name || version.version_number,
					publishedAt: version.date_published ?? null,
					recommendedMemoryMb: null,
					sizeBytes: file?.size ?? null,
					type: releaseType(version.version_type),
				};
			});
		}
		if (source === "curseforge") {
			const modId = await this.curseforgeModId(packId);
			const raw = await this.requireCurseforge().get(
				`/mods/${modId}/files?pageSize=50`,
				CurseForgeFiles,
				VERSIONS_TTL_MS
			);
			return raw.data.map((file) => {
				const loader = file.gameVersions
					.map((entry) => entry.toLowerCase())
					.find((entry) => LOADERS.has(entry));
				return {
					gameVersion:
						file.gameVersions.find((entry) => GAME_VERSION.test(entry)) ?? null,
					id: String(file.id),
					loader: loader ?? null,
					minMemoryMb: null,
					name: file.displayName,
					publishedAt: file.fileDate ?? null,
					recommendedMemoryMb: null,
					sizeBytes: file.fileLength ?? null,
					type: CF_RELEASE[file.releaseType] ?? "release",
				};
			});
		}
		const pack = await this.ftbPack(packId);
		return [...pack.versions]
			.sort((a, b) => (b.updated ?? b.id) - (a.updated ?? a.id))
			.slice(0, MAX_VERSIONS)
			.map((version) => ({
				gameVersion:
					version.targets.find((t) => t.name === "minecraft")?.version ?? null,
				id: String(version.id),
				loader:
					version.targets
						.find((t) => LOADERS.has(t.name.toLowerCase()))
						?.name.toLowerCase() ?? null,
				minMemoryMb: version.specs?.minimum ?? null,
				name: version.name,
				publishedAt: isoFromSeconds(version.updated),
				recommendedMemoryMb: version.specs?.recommended ?? null,
				sizeBytes: null,
				type: releaseType(version.type),
			}));
	}

	/** The selected version (newest release when omitted), or null when the source lists none. */
	async resolveVersion(
		source: ModpackSource,
		packId: string,
		versionId: string | undefined
	): Promise<ModpackVersion | null> {
		const versions = await this.versions(source, packId);
		if (versionId) {
			const found = versions.find((version) => version.id === versionId);
			if (!found) {
				throw notFound("Unknown modpack version");
			}
			return found;
		}
		return (
			versions.find((version) => version.type === "release") ??
			versions[0] ??
			null
		);
	}
}

function ftbHit(pack: FtbPackT): ModpackHit {
	const [latest] = [...pack.versions].sort(
		(a, b) => (b.updated ?? 0) - (a.updated ?? 0)
	);
	return {
		author: pack.authors[0]?.name ?? "FTB",
		description: pack.synopsis,
		downloads: pack.installs,
		gameVersions: latest
			? latest.targets
					.filter((t) => t.name === "minecraft")
					.map((t) => t.version)
			: [],
		iconUrl: pack.art.find((art) => art.type === "square")?.url ?? null,
		loaders: latest
			? latest.targets
					.map((t) => t.name.toLowerCase())
					.filter((name) => LOADERS.has(name))
			: [],
		minMemoryMb: latest?.specs?.minimum ?? null,
		packId: String(pack.id),
		pageUrl: `https://www.feed-the-beast.com/modpacks/${pack.id}`,
		slug: String(pack.id),
		source: "ftb",
		title: pack.name,
		updatedAt: isoFromSeconds(pack.updated ?? latest?.updated),
	};
}

/** Cheapest plan (price order) with at least `memoryMb` game memory for the game and location. */
export function cheapestPlanWithMemory(
	gameId: string,
	location: LocationId,
	memoryMb: number
): PlanId | null {
	const game = GAMES[gameId as keyof typeof GAMES];
	if (!game) {
		return null;
	}
	return (
		PLAN_LIST.find(
			(plan) =>
				gameMemoryMb(plan) >= memoryMb &&
				planSupportsGame(plan, game) &&
				planAvailableIn(plan, location)
		)?.id ?? null
	);
}

/** Memory and disk preflight of a modpack install (see `@alchemy/shared/modpacks`). */
export function modpackPreflight(input: {
	force: boolean;
	freeDiskBytes: number | null;
	gameId: string;
	location: LocationId;
	planId: PlanId;
	version: ModpackVersion | null;
}): ModpackPreflight {
	const plan = PLANS[input.planId];
	const availableMb = plan ? gameMemoryMb(plan) : 0;
	const { version } = input;
	const requiredMb = version?.minMemoryMb ?? DEFAULT_MODPACK_MIN_MEMORY_MB;
	const recommendedMb = version?.recommendedMemoryMb ?? null;
	const memoryOk = availableMb >= requiredMb;
	const wanted = recommendedMb ?? requiredMb;
	const suggestedPlanId =
		availableMb >= wanted
			? null
			: cheapestPlanWithMemory(input.gameId, input.location, wanted);
	const requiredBytes = version?.sizeBytes
		? version.sizeBytes * MODPACK_DISK_FACTOR
		: null;
	const diskOk =
		requiredBytes === null ||
		input.freeDiskBytes === null ||
		input.freeDiskBytes >= requiredBytes;
	const warnings: string[] = [];
	if (!memoryOk) {
		warnings.push(
			`This pack needs at least ${requiredMb} MB of memory; the plan gives the game ${availableMb} MB`
		);
	} else if (recommendedMb && availableMb < recommendedMb) {
		warnings.push(`The pack recommends ${recommendedMb} MB of memory`);
	}
	if (!diskOk && requiredBytes !== null) {
		warnings.push(
			`About ${Math.ceil(requiredBytes / MIB)} MiB of free disk is needed (${Math.floor((input.freeDiskBytes ?? 0) / MIB)} MiB free)`
		);
	}
	if (input.freeDiskBytes === null) {
		warnings.push("Free disk space is unknown while the server is offline");
	}
	return {
		disk: { freeBytes: input.freeDiskBytes, ok: diskOk, requiredBytes },
		memory: {
			availableMb,
			ok: memoryOk,
			recommendedMb,
			requiredMb,
			suggestedPlanId,
		},
		ok: diskOk && (memoryOk || input.force),
		version,
		warnings,
	};
}
