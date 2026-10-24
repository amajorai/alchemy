import {
	HANGAR_API_BASE,
	isAllowedModDownloadUrl,
	isSafeJarName,
	MAX_MOD_FILE_BYTES,
	type ModSearchHit,
	type ModSearchQuery,
	ModSearchQuerySchema,
	type ModTarget,
	type ModVersion,
	type PluginSource,
	SPIGET_API_BASE,
} from "@alchemy/shared/mods";
import { z } from "zod";

import { ApiHttpError, badRequest, notFound } from "../lib/errors";
import { JsonClient } from "../lib/json-client";
import type { ModInstallPlan } from "./mods";

const SEARCH_TTL_MS = 60_000;
const VERSIONS_TTL_MS = 10 * 60_000;
const CACHE_ENTRIES = 500;
const HANGAR_ID = /^[\w.-]{1,64}\/[\w.-]{1,64}$/;
const SPIGET_ID = /^\d{1,10}$/;
const UNSAFE_NAME = /[^\w.+-]+/g;
const HANGAR_SORT: Record<string, string> = {
	downloads: "-downloads",
	follows: "-stars",
	newest: "-newest",
	relevance: "",
	updated: "-updated",
};
const SPIGET_SORT: Record<string, string> = {
	downloads: "-downloads",
	follows: "-likes",
	newest: "-releaseDate",
	relevance: "-downloads",
	updated: "-updateDate",
};

const HangarProjects = z.object({
	pagination: z
		.object({ count: z.number().default(0) })
		.partial()
		.default({}),
	result: z.array(
		z.object({
			avatarUrl: z.string().nullable().optional(),
			description: z.string().default(""),
			lastUpdated: z.string().default(""),
			name: z.string(),
			namespace: z.object({ owner: z.string(), slug: z.string() }),
			stats: z
				.object({
					downloads: z.number().default(0),
					stars: z.number().default(0),
				})
				.partial()
				.default({}),
		})
	),
});
const HangarVersions = z.object({
	result: z.array(
		z.object({
			createdAt: z.string().default(""),
			downloads: z
				.record(
					z.string(),
					z.object({
						downloadUrl: z.string().nullable().optional(),
						externalUrl: z.string().nullable().optional(),
						fileInfo: z
							.object({
								name: z.string(),
								sha256Hash: z.string().default(""),
								sizeBytes: z.number().default(0),
							})
							.nullable()
							.optional(),
					})
				)
				.default({}),
			name: z.string(),
			platformDependencies: z
				.record(z.string(), z.array(z.string()))
				.default({}),
		})
	),
});
const SpigetResource = z.object({
	downloads: z.number().default(0),
	external: z.boolean().default(false),
	file: z
		.object({
			size: z.number().optional(),
			sizeUnit: z.string().optional(),
			type: z.string().optional(),
		})
		.partial()
		.optional(),
	icon: z.object({ url: z.string().optional() }).partial().optional(),
	id: z.number(),
	likes: z.number().default(0),
	name: z.string(),
	premium: z.boolean().default(false),
	tag: z.string().default(""),
	testedVersions: z.array(z.string()).default([]),
	updateDate: z.number().optional(),
	version: z.object({ id: z.number() }).partial().optional(),
});
const SpigetVersion = z.object({
	id: z.number(),
	name: z.string().default(""),
	releaseDate: z.number().optional(),
});

const SIZE_UNITS: Record<string, number> = {
	GB: 1024 ** 3,
	KB: 1024,
	MB: 1024 ** 2,
};

/**
 * Hangar (PaperMC) and Spiget (SpigotMC) plugin sources (v4 F6), plugin
 * targets only. Files are installed with the Modrinth flow (`fs.pull`),
 * after checking the host allowlist of the source.
 */
export class PluginSources {
	private readonly hangar: JsonClient;
	private readonly spiget: JsonClient;

	constructor(options: { fetch?: typeof fetch; userAgent: string }) {
		const common = {
			cacheEntries: CACHE_ENTRIES,
			fetch: options.fetch,
			headers: { "User-Agent": options.userAgent },
		};
		this.hangar = new JsonClient({
			...common,
			baseUrl: HANGAR_API_BASE,
			name: "hangar",
		});
		this.spiget = new JsonClient({
			...common,
			baseUrl: SPIGET_API_BASE,
			name: "spiget",
		});
	}

	static assertPluginTarget(target: ModTarget, source: PluginSource): void {
		if (source !== "modrinth" && target.kind !== "plugin") {
			throw badRequest(`${source} only has plugins; this server loads mods`);
		}
	}

	async search(
		source: Exclude<PluginSource, "modrinth">,
		target: ModTarget,
		raw: ModSearchQuery
	): Promise<{
		hits: ModSearchHit[];
		limit: number;
		offset: number;
		totalHits: number;
	}> {
		const query = ModSearchQuerySchema.parse(raw);
		if (source === "hangar") {
			const params = new URLSearchParams({
				limit: String(query.limit),
				offset: String(query.offset),
				platform: "PAPER",
			});
			if (query.query) {
				params.set("q", query.query);
			}
			const sort = HANGAR_SORT[query.sort];
			if (sort) {
				params.set("sort", sort);
			}
			if (target.gameVersion) {
				params.set("version", target.gameVersion);
			}
			const result = await this.hangar.get(
				`/projects?${params}`,
				HangarProjects,
				SEARCH_TTL_MS
			);
			return {
				hits: result.result.map((project) => ({
					author: project.namespace.owner,
					categories: [],
					dateModified: project.lastUpdated,
					description: project.description,
					downloads: project.stats.downloads ?? 0,
					follows: project.stats.stars ?? 0,
					iconUrl: project.avatarUrl ?? null,
					projectId: `${project.namespace.owner}/${project.namespace.slug}`,
					projectType: "plugin",
					slug: project.namespace.slug,
					source: "hangar",
					title: project.name,
				})),
				limit: query.limit,
				offset: query.offset,
				totalHits: result.pagination.count ?? result.result.length,
			};
		}
		const fields =
			"id,name,tag,downloads,likes,premium,external,file,testedVersions,updateDate,icon,version";
		const params = new URLSearchParams({
			fields,
			page: String(Math.floor(query.offset / query.limit) + 1),
			size: String(query.limit),
			sort: SPIGET_SORT[query.sort] ?? "-downloads",
		});
		const path = query.query
			? `/search/resources/${encodeURIComponent(query.query)}?${params}`
			: `/resources?${params}`;
		const resources = await this.spiget.get(
			path,
			z.array(SpigetResource),
			SEARCH_TTL_MS
		);
		const installable = resources.filter(
			(resource) => !(resource.premium || resource.external)
		);
		return {
			hits: installable.map((resource) => ({
				author: "",
				categories: [],
				dateModified: resource.updateDate
					? new Date(resource.updateDate * 1000).toISOString()
					: "",
				description: resource.tag,
				downloads: resource.downloads,
				follows: resource.likes,
				iconUrl: resource.icon?.url
					? `https://www.spigotmc.org/${resource.icon.url}`
					: null,
				projectId: String(resource.id),
				projectType: "plugin",
				slug: String(resource.id),
				source: "spiget",
				title: resource.name,
			})),
			limit: query.limit,
			offset: query.offset,
			// Spiget has no total count: report "more" while full pages come back.
			totalHits:
				query.offset +
				installable.length +
				(resources.length === query.limit ? query.limit : 0),
		};
	}

	async versions(
		source: Exclude<PluginSource, "modrinth">,
		projectId: string,
		target: ModTarget
	): Promise<ModVersion[]> {
		if (source === "hangar") {
			if (!HANGAR_ID.test(projectId)) {
				throw notFound("Unknown Hangar project");
			}
			const params = new URLSearchParams({ limit: "25", platform: "PAPER" });
			if (target.gameVersion) {
				params.set("platformVersion", target.gameVersion);
			}
			const result = await this.hangar.get(
				`/projects/${projectId.split("/").map(encodeURIComponent).join("/")}/versions?${params}`,
				HangarVersions,
				VERSIONS_TTL_MS
			);
			return result.result.map((version) => {
				const download = version.downloads.PAPER;
				const info = download?.fileInfo;
				return {
					datePublished: version.createdAt,
					dependencies: [],
					downloads: 0,
					// Versions with only an external URL are not installable (no files).
					files:
						download?.downloadUrl && info
							? [
									{
										filename: info.name,
										primary: true,
										sha1: "",
										sha256: info.sha256Hash,
										sha512: "",
										size: info.sizeBytes,
										url: download.downloadUrl,
									},
								]
							: [],
					gameVersions: version.platformDependencies.PAPER ?? [],
					id: version.name,
					loaders: ["paper"],
					name: version.name,
					projectId,
					versionNumber: version.name,
					versionType: "release",
				};
			});
		}
		if (!SPIGET_ID.test(projectId)) {
			throw notFound("Unknown Spiget resource");
		}
		const resource = await this.spiget.get(
			`/resources/${projectId}`,
			SpigetResource,
			VERSIONS_TTL_MS
		);
		const versions = await this.spiget
			.get(
				`/resources/${projectId}/versions?size=10&sort=-releaseDate`,
				z.array(SpigetVersion),
				VERSIONS_TTL_MS
			)
			.catch(() => []);
		const [latest] = versions;
		const unit = SIZE_UNITS[resource.file?.sizeUnit ?? ""] ?? 1;
		// Spiget serves only the newest file: one installable version.
		return [
			{
				datePublished: latest?.releaseDate
					? new Date(latest.releaseDate * 1000).toISOString()
					: "",
				dependencies: [],
				downloads: resource.downloads,
				files:
					resource.premium || resource.external
						? []
						: [
								{
									filename: `${resource.name.replace(UNSAFE_NAME, "-").slice(0, 80) || "plugin"}-${projectId}.jar`,
									primary: true,
									sha1: "",
									sha512: "",
									size: Math.round((resource.file?.size ?? 0) * unit),
									url: `${SPIGET_API_BASE}/resources/${projectId}/download`,
								},
							],
				gameVersions: resource.testedVersions,
				id: String(latest?.id ?? resource.version?.id ?? projectId),
				loaders: ["spigot", "paper"],
				name: latest?.name || "Latest",
				projectId,
				versionNumber: latest?.name || "latest",
				versionType: "release",
			},
		];
	}

	/** Resolve and validate a Hangar / Spiget install (Spiget: its 302 to the CDN). */
	async planInstall(
		source: Exclude<PluginSource, "modrinth">,
		target: ModTarget,
		input: { projectId: string; versionId?: string }
	): Promise<ModInstallPlan & { source: PluginSource }> {
		PluginSources.assertPluginTarget(target, source);
		const versions = await this.versions(source, input.projectId, target);
		const version = input.versionId
			? versions.find((entry) => entry.id === input.versionId)
			: versions.find((entry) => entry.files.length > 0);
		if (!version) {
			throw notFound(
				"No installable version of this plugin supports the server"
			);
		}
		const [file] = version.files;
		if (!file) {
			throw badRequest("This version is only available on an external site");
		}
		let { url } = file;
		if (source === "spiget") {
			const location = await this.spiget.redirectTarget(
				`/resources/${input.projectId}/download`
			);
			if (!location) {
				throw badRequest("Spiget did not provide a download for this resource");
			}
			url = new URL(location, SPIGET_API_BASE).toString();
		}
		if (!isAllowedModDownloadUrl(url, source)) {
			throw badRequest(`Only files hosted by ${source} can be installed`);
		}
		if (!isSafeJarName(file.filename)) {
			throw badRequest("Only .jar files can be installed");
		}
		if (file.size > MAX_MOD_FILE_BYTES) {
			throw new ApiHttpError(413, "too_large", "That file is too large");
		}
		const title = input.projectId.split("/").at(-1) ?? input.projectId;
		return {
			file: { filename: file.filename, sha1: "", size: file.size, url },
			path: `${target.directory}/${file.filename}`,
			projectTitle: title,
			source,
			version,
		};
	}
}
