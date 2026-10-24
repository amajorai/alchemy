import {
	compareMinecraftVersions,
	FABRIC_META_API,
	FORGE_PROMOTIONS_URL,
	isSupportedMinecraftVersion,
	MAX_VERSIONS,
	type MinecraftServerType,
	type MinecraftVersion,
	type MinecraftVersionsResponse,
	MOJANG_VERSION_MANIFEST_URL,
	NEOFORGE_MAVEN_VERSIONS_URL,
	neoforgeMinecraftVersion,
	PAPER_FILL_API,
	PURPUR_API,
	QUILT_META_API,
	VERSION_CACHE_TTL_MS,
	type VersionChannel,
} from "@alchemy/shared/versions";
import { z } from "zod";

import { ApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("versions");

const REQUEST_TIMEOUT_MS = 10_000;
const PRERELEASE = /-(?:pre|rc)|pre\d|rc\d/i;
const SNAPSHOT = /snapshot|^\d{2}w\d{2}[a-z]$/i;
const PAPER_RC = /-rc|-pre|-beta|-alpha/i;

interface CachedList {
	fetchedAt: number;
	latest: string | null;
	versions: Omit<MinecraftVersion, "supported">[];
}

const Mojang = z.object({
	latest: z.object({ release: z.string(), snapshot: z.string() }).partial(),
	versions: z.array(
		z.object({
			id: z.string(),
			releaseTime: z.string().optional(),
			type: z.string(),
		})
	),
});
const PaperProject = z.object({
	versions: z.record(z.string(), z.array(z.string())),
});
const Purpur = z.object({
	metadata: z.object({ current: z.string().optional() }).partial().optional(),
	versions: z.array(z.string()),
});
const FabricGame = z.array(
	z.object({ stable: z.boolean(), version: z.string() })
);
const ForgePromos = z.object({ promos: z.record(z.string(), z.string()) });
const NeoForge = z.object({ versions: z.array(z.string()) });

function channelOf(id: string, stable?: boolean): VersionChannel {
	if (SNAPSHOT.test(id)) {
		return "snapshot";
	}
	if (PRERELEASE.test(id) || stable === false) {
		return "beta";
	}
	return "release";
}

function newestFirst<T extends { version: string }>(items: T[]): T[] {
	return [...items].sort((a, b) =>
		compareMinecraftVersions(b.version, a.version)
	);
}

/**
 * Proxy + cache of the upstream Minecraft version lists (v4 F7). Entries
 * live VERSION_CACHE_TTL_MS; on upstream errors the stale list is served
 * (`stale: true`), else 502 `versions_unavailable`.
 */
export class VersionCatalog {
	private readonly fetchImpl: typeof fetch;
	private readonly cache = new Map<MinecraftServerType, CachedList>();
	private readonly inflight = new Map<
		MinecraftServerType,
		Promise<CachedList>
	>();
	private readonly userAgent: string;

	constructor(options: { fetch?: typeof fetch; userAgent?: string } = {}) {
		this.fetchImpl = options.fetch ?? fetch;
		this.userAgent = options.userAgent ?? "alchemy-game-cloud/4.0";
	}

	async list(
		type: MinecraftServerType,
		snapshots: boolean,
		now = Date.now()
	): Promise<MinecraftVersionsResponse> {
		let entry = this.cache.get(type);
		let stale = false;
		if (!entry || now - entry.fetchedAt > VERSION_CACHE_TTL_MS) {
			try {
				entry = await this.refresh(type);
			} catch (error) {
				log.warn("version upstream failed", {
					error: errorMessage(error),
					type,
				});
				if (!entry) {
					throw new ApiHttpError(
						502,
						"versions_unavailable",
						"The version list is unavailable right now, try again shortly"
					);
				}
				stale = true;
			}
		}
		const versions = entry.versions
			.filter((version) => snapshots || version.channel !== "snapshot")
			.slice(0, MAX_VERSIONS)
			.map((version) => ({
				...version,
				supported: isSupportedMinecraftVersion(version.version),
			}));
		return {
			fetchedAt: new Date(entry.fetchedAt).toISOString(),
			latest: entry.latest,
			stale,
			type,
			versions,
		};
	}

	/** Whether `version` exists upstream for the type (LATEST/SNAPSHOT always). */
	async exists(type: MinecraftServerType, version: string): Promise<boolean> {
		if (version === "LATEST" || version === "SNAPSHOT") {
			return true;
		}
		const list = await this.list(type, true);
		return list.versions.some((entry) => entry.version === version);
	}

	private refresh(type: MinecraftServerType): Promise<CachedList> {
		const running = this.inflight.get(type);
		if (running) {
			return running;
		}
		const job = this.load(type)
			.then((list) => {
				this.cache.set(type, list);
				return list;
			})
			.finally(() => this.inflight.delete(type));
		this.inflight.set(type, job);
		return job;
	}

	private async getJson<S extends z.ZodType>(
		url: string,
		schema: S
	): Promise<z.infer<S>> {
		const response = await this.fetchImpl(url, {
			headers: { accept: "application/json", "user-agent": this.userAgent },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) {
			throw new Error(`${url} answered ${response.status}`);
		}
		return schema.parse(await response.json());
	}

	private load(type: MinecraftServerType): Promise<CachedList> {
		const fetchedAt = Date.now();
		switch (type) {
			case "VANILLA":
				return this.loadVanilla(fetchedAt);
			case "PAPER":
				return this.loadPaper(fetchedAt);
			case "PURPUR":
				return this.loadPurpur(fetchedAt);
			case "FABRIC":
			case "QUILT":
				return this.loadFabricLike(type, fetchedAt);
			case "FORGE":
				return this.loadForge(fetchedAt);
			case "NEOFORGE":
				return this.loadNeoForge(fetchedAt);
			default:
				return Promise.reject(new Error(`Unknown server type ${String(type)}`));
		}
	}

	private async loadVanilla(fetchedAt: number): Promise<CachedList> {
		const raw = await this.getJson(MOJANG_VERSION_MANIFEST_URL, Mojang);
		const versions = raw.versions
			.filter((v) => v.type === "release" || v.type === "snapshot")
			.map((v) => ({
				channel: (v.type === "snapshot"
					? "snapshot"
					: channelOf(v.id)) as VersionChannel,
				loaderVersion: null,
				releasedAt: v.releaseTime
					? new Date(v.releaseTime).toISOString()
					: null,
				version: v.id,
			}));
		return { fetchedAt, latest: raw.latest.release ?? null, versions };
	}

	private async loadPaper(fetchedAt: number): Promise<CachedList> {
		const raw = await this.getJson(
			`${PAPER_FILL_API}/projects/paper`,
			PaperProject
		);
		const ids = Object.values(raw.versions).flat();
		const versions = newestFirst(
			ids.map((id) => ({
				channel: (PAPER_RC.test(id) ? "beta" : "release") as VersionChannel,
				loaderVersion: null,
				releasedAt: null,
				version: id,
			}))
		);
		return {
			fetchedAt,
			latest: versions.find((v) => v.channel === "release")?.version ?? null,
			versions,
		};
	}

	private async loadPurpur(fetchedAt: number): Promise<CachedList> {
		const raw = await this.getJson(`${PURPUR_API}/purpur`, Purpur);
		const versions = newestFirst(
			raw.versions.map((id) => ({
				channel: channelOf(id),
				loaderVersion: null,
				releasedAt: null,
				version: id,
			}))
		);
		return {
			fetchedAt,
			latest: raw.metadata?.current ?? versions[0]?.version ?? null,
			versions,
		};
	}

	private async loadFabricLike(
		type: MinecraftServerType,
		fetchedAt: number
	): Promise<CachedList> {
		const base = type === "FABRIC" ? FABRIC_META_API : QUILT_META_API;
		const raw = await this.getJson(`${base}/versions/game`, FabricGame);
		const versions = raw.map((v) => ({
			channel: channelOf(v.version, v.stable),
			loaderVersion: null,
			releasedAt: null,
			version: v.version,
		}));
		return {
			fetchedAt,
			latest: raw.find((v) => v.stable)?.version ?? null,
			versions,
		};
	}

	private async loadForge(fetchedAt: number): Promise<CachedList> {
		const raw = await this.getJson(FORGE_PROMOTIONS_URL, ForgePromos);
		const byVersion = new Map<string, string>();
		for (const [key, forge] of Object.entries(raw.promos)) {
			const [mc, kind] = key.split("-");
			if (!mc) {
				continue;
			}
			if (kind === "recommended" || !byVersion.has(mc)) {
				byVersion.set(mc, forge);
			}
		}
		const versions = newestFirst(
			[...byVersion].map(([mc, forge]) => ({
				channel: channelOf(mc),
				loaderVersion: forge,
				releasedAt: null,
				version: mc,
			}))
		);
		return { fetchedAt, latest: versions[0]?.version ?? null, versions };
	}

	private async loadNeoForge(fetchedAt: number): Promise<CachedList> {
		const raw = await this.getJson(NEOFORGE_MAVEN_VERSIONS_URL, NeoForge);
		const byVersion = new Map<string, string>();
		for (const neo of raw.versions) {
			const mc = neoforgeMinecraftVersion(neo);
			if (!mc) {
				continue;
			}
			const beta = neo.includes("beta");
			const current = byVersion.get(mc);
			// Maven lists oldest first: the last stable build wins.
			if (!(current && beta) || current.includes("beta")) {
				byVersion.set(mc, neo);
			}
		}
		const versions = newestFirst(
			[...byVersion].map(([mc, neo]) => ({
				channel: (neo.includes("beta")
					? "beta"
					: channelOf(mc)) as VersionChannel,
				loaderVersion: neo,
				releasedAt: null,
				version: mc,
			}))
		);
		return {
			fetchedAt,
			latest: versions.find((v) => v.channel === "release")?.version ?? null,
			versions,
		};
	}
}
