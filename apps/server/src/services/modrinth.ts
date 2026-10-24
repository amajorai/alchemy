import {
	MODRINTH_API_BASE,
	type ModSearchQuery,
	ModSearchQuerySchema,
	type ModSearchResponse,
	type ModTarget,
	type ModVersion,
	modrinthFacets,
} from "@alchemy/shared/mods";
import { z } from "zod";

import { ApiHttpError, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { LruCache } from "../lib/lru-cache";

const log = createLogger("modrinth");

const SEARCH_TTL_MS = 60_000;
const VERSIONS_TTL_MS = 10 * 60_000;
const TAGS_TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_ENTRIES = 500;
const MAX_HASHES = 100;

// ---------------------------------------------------------------------------
// Upstream (Modrinth API v2) shapes, validated loosely: unknown fields pass.
// ---------------------------------------------------------------------------

const UpstreamHit = z.object({
	author: z.string().default(""),
	categories: z.array(z.string()).default([]),
	date_modified: z.string().default(""),
	description: z.string().default(""),
	display_categories: z.array(z.string()).optional(),
	downloads: z.number().default(0),
	follows: z.number().default(0),
	icon_url: z.string().nullable().optional(),
	project_id: z.string(),
	project_type: z.string().default("mod"),
	slug: z.string(),
	title: z.string(),
});

const UpstreamSearch = z.object({
	hits: z.array(UpstreamHit),
	limit: z.number(),
	offset: z.number(),
	total_hits: z.number(),
});

const UpstreamFile = z.object({
	filename: z.string(),
	hashes: z
		.object({ sha1: z.string().optional(), sha512: z.string().optional() })
		.default({}),
	primary: z.boolean().default(false),
	size: z.number().default(0),
	url: z.string(),
});

const DEPENDENCY_TYPES = [
	"required",
	"optional",
	"incompatible",
	"embedded",
] as const;
const VERSION_TYPES = ["release", "beta", "alpha"] as const;

const UpstreamVersion = z.object({
	date_published: z.string().default(""),
	dependencies: z
		.array(
			z.object({
				dependency_type: z.string(),
				project_id: z.string().nullable().optional(),
				version_id: z.string().nullable().optional(),
			})
		)
		.default([]),
	downloads: z.number().default(0),
	files: z.array(UpstreamFile).default([]),
	game_versions: z.array(z.string()).default([]),
	id: z.string(),
	loaders: z.array(z.string()).default([]),
	name: z.string().default(""),
	project_id: z.string(),
	version_number: z.string().default(""),
	version_type: z.string().default("release"),
});
type UpstreamVersionT = z.infer<typeof UpstreamVersion>;

const UpstreamProject = z.object({
	id: z.string(),
	project_type: z.string().default("mod"),
	slug: z.string(),
	title: z.string(),
});

const UpstreamGameVersions = z.array(
	z.object({ version: z.string(), version_type: z.string() })
);

function toVersion(raw: UpstreamVersionT): ModVersion {
	return {
		datePublished: raw.date_published,
		dependencies: raw.dependencies
			.filter((dep) =>
				(DEPENDENCY_TYPES as readonly string[]).includes(dep.dependency_type)
			)
			.map((dep) => ({
				dependencyType:
					dep.dependency_type as (typeof DEPENDENCY_TYPES)[number],
				projectId: dep.project_id ?? null,
				versionId: dep.version_id ?? null,
			})),
		downloads: raw.downloads,
		files: raw.files.map((file) => ({
			filename: file.filename,
			primary: file.primary,
			sha1: file.hashes.sha1 ?? "",
			sha512: file.hashes.sha512 ?? "",
			size: file.size,
			url: file.url,
		})),
		gameVersions: raw.game_versions,
		id: raw.id,
		loaders: raw.loaders,
		name: raw.name,
		projectId: raw.project_id,
		versionNumber: raw.version_number,
		versionType: (VERSION_TYPES as readonly string[]).includes(raw.version_type)
			? (raw.version_type as ModVersion["versionType"])
			: "alpha",
	};
}

const VERSION_RANK: Record<ModVersion["versionType"], number> = {
	alpha: 2,
	beta: 1,
	release: 0,
};

/** Newest first, releases before betas before alphas. */
export function sortVersions(versions: ModVersion[]): ModVersion[] {
	return [...versions].sort((a, b) => {
		const rank = VERSION_RANK[a.versionType] - VERSION_RANK[b.versionType];
		if (rank !== 0) {
			return rank;
		}
		return b.datePublished.localeCompare(a.datePublished);
	});
}

export interface ModrinthClientOptions {
	baseUrl?: string;
	fetch?: typeof fetch;
	userAgent?: string;
}

const PROJECT_ID = /^[\w.-]{1,64}$/;
const TRAILING_SLASHES = /\/+$/;

/**
 * Thin, cached client for the Modrinth API v2 (F4). Errors become
 * `502 modrinth_unavailable` (or 404 for unknown projects/versions).
 */
export class ModrinthClient {
	private readonly baseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly userAgent: string;
	private readonly cache = new LruCache<unknown>(CACHE_ENTRIES);

	constructor(options: ModrinthClientOptions = {}) {
		this.baseUrl = (options.baseUrl ?? MODRINTH_API_BASE).replace(
			TRAILING_SLASHES,
			""
		);
		this.fetchImpl = options.fetch ?? fetch;
		this.userAgent =
			options.userAgent ?? "alchemy-game-cloud/2.0 (https://alchemy.run)";
	}

	async search(
		target: ModTarget,
		query: ModSearchQuery
	): Promise<Omit<ModSearchResponse, "target">> {
		const q = ModSearchQuerySchema.parse(query);
		const params = new URLSearchParams({
			facets: JSON.stringify(modrinthFacets(target)),
			index: q.sort,
			limit: String(q.limit),
			offset: String(q.offset),
		});
		if (q.query) {
			params.set("query", q.query);
		}
		const raw = await this.getJson(
			`/search?${params.toString()}`,
			UpstreamSearch,
			SEARCH_TTL_MS
		);
		return {
			hits: raw.hits.map((hit) => ({
				author: hit.author,
				categories: hit.display_categories ?? hit.categories,
				dateModified: hit.date_modified,
				description: hit.description,
				downloads: hit.downloads,
				follows: hit.follows,
				iconUrl: hit.icon_url ? hit.icon_url : null,
				projectId: hit.project_id,
				projectType: hit.project_type,
				slug: hit.slug,
				title: hit.title,
			})),
			limit: raw.limit,
			offset: raw.offset,
			totalHits: raw.total_hits,
		};
	}

	/** Versions compatible with the target, newest release first. */
	async versions(
		projectIdOrSlug: string,
		target: ModTarget
	): Promise<ModVersion[]> {
		const id = this.checkId(projectIdOrSlug);
		const params = new URLSearchParams({
			include_changelog: "false",
			loaders: JSON.stringify(target.loaders),
		});
		if (target.gameVersion) {
			params.set("game_versions", JSON.stringify([target.gameVersion]));
		}
		const raw = await this.getJson(
			`/project/${encodeURIComponent(id)}/version?${params.toString()}`,
			z.array(UpstreamVersion),
			VERSIONS_TTL_MS
		);
		return sortVersions(raw.map(toVersion));
	}

	async version(versionId: string): Promise<ModVersion> {
		const id = this.checkId(versionId);
		const raw = await this.getJson(
			`/version/${encodeURIComponent(id)}`,
			UpstreamVersion,
			VERSIONS_TTL_MS
		);
		return toVersion(raw);
	}

	async project(projectIdOrSlug: string): Promise<{
		id: string;
		projectTypes: string[];
		slug: string;
		title: string;
	}> {
		const id = this.checkId(projectIdOrSlug);
		const raw = await this.getJson(
			`/project/${encodeURIComponent(id)}`,
			UpstreamProject.extend({
				all_project_types: z.array(z.string()).optional(),
			}),
			VERSIONS_TTL_MS
		);
		return {
			id: raw.id,
			projectTypes: raw.all_project_types ?? [raw.project_type],
			slug: raw.slug,
			title: raw.title,
		};
	}

	/** Newest `release` game version (what itzg resolves VERSION=LATEST to); cached 1h. */
	async latestRelease(): Promise<string | null> {
		try {
			const versions = await this.getJson(
				"/tag/game_version",
				UpstreamGameVersions,
				TAGS_TTL_MS
			);
			return (
				versions.find((entry) => entry.version_type === "release")?.version ??
				null
			);
		} catch (error) {
			log.warn("latest game version lookup failed", {
				error: errorMessage(error),
			});
			return null;
		}
	}

	/** Identify files by sha1 (installed jars). Unknown hashes are absent. */
	async versionsByHash(sha1s: string[]): Promise<Record<string, ModVersion>> {
		const hashes = [...new Set(sha1s)].slice(0, MAX_HASHES);
		if (hashes.length === 0) {
			return {};
		}
		const raw = await this.request(
			"/version_files",
			z.record(z.string(), UpstreamVersion),
			{
				body: JSON.stringify({ algorithm: "sha1", hashes }),
				headers: { "Content-Type": "application/json" },
				method: "POST",
			}
		);
		const out: Record<string, ModVersion> = {};
		for (const [hash, version] of Object.entries(raw)) {
			out[hash] = toVersion(version);
		}
		return out;
	}

	private checkId(id: string): string {
		if (!PROJECT_ID.test(id)) {
			throw notFound("Unknown Modrinth project or version");
		}
		return id;
	}

	private async getJson<S extends z.ZodType>(
		path: string,
		schema: S,
		ttlMs: number
	): Promise<z.infer<S>> {
		const cached = this.cache.get(path);
		if (cached !== undefined) {
			return cached as z.infer<S>;
		}
		const value = await this.request(path, schema, { method: "GET" });
		this.cache.set(path, value, ttlMs);
		return value;
	}

	private async request<S extends z.ZodType>(
		path: string,
		schema: S,
		init: RequestInit
	): Promise<z.infer<S>> {
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}${path}`, {
				...init,
				headers: {
					Accept: "application/json",
					"User-Agent": this.userAgent,
					...(init.headers as Record<string, string> | undefined),
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			log.warn("modrinth request failed", {
				error: errorMessage(error),
				path,
			});
			throw unavailable();
		}
		if (response.status === 404) {
			throw notFound("Unknown Modrinth project or version");
		}
		if (response.status === 429) {
			throw new ApiHttpError(
				503,
				"modrinth_rate_limited",
				"Modrinth is rate limiting requests, try again in a minute"
			);
		}
		if (!response.ok) {
			log.warn("modrinth error response", { path, status: response.status });
			throw unavailable();
		}
		const parsed = schema.safeParse(await response.json().catch(() => null));
		if (!parsed.success) {
			log.warn("unexpected modrinth response", { path });
			throw unavailable();
		}
		return parsed.data;
	}
}

function unavailable(): ApiHttpError {
	return new ApiHttpError(
		502,
		"modrinth_unavailable",
		"Modrinth could not be reached, try again later"
	);
}
