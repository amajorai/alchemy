import { describe, expect, test } from "bun:test";
import type { ModTarget } from "@alchemy/shared/mods";

import { LruCache } from "../src/lib/lru-cache";
import { parsePlayerList } from "../src/lib/player-lists";
import { ModrinthClient, sortVersions } from "../src/services/modrinth";
import {
	effectiveVariables,
	isCompatible,
	planModInstall,
	unsupportedReason,
} from "../src/services/mods";

const target: ModTarget = {
	directory: "plugins",
	gameVersion: "1.21.4",
	kind: "plugin",
	loaders: ["paper", "spigot", "bukkit"],
	serverType: "PAPER",
};

function upstreamVersion(overrides: Record<string, unknown> = {}) {
	return {
		date_published: "2026-01-01T00:00:00Z",
		dependencies: [
			{ dependency_type: "required", project_id: "dep", version_id: null },
		],
		downloads: 5,
		files: [
			{
				filename: "WorldEdit-7.4.jar",
				hashes: { sha1: "a".repeat(40), sha512: "b".repeat(128) },
				primary: true,
				size: 1000,
				url: "https://cdn.modrinth.com/data/P1/versions/V1/WorldEdit-7.4.jar",
			},
		],
		game_versions: ["1.21.4"],
		id: "V1",
		loaders: ["paper"],
		name: "WorldEdit 7.4",
		project_id: "P1",
		version_number: "7.4",
		version_type: "release",
		...overrides,
	};
}

function fakeModrinth(routes: Record<string, unknown>) {
	const requests: { method: string; url: string; userAgent: string | null }[] =
		[];
	const fetchImpl = ((input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		requests.push({
			method: init?.method ?? "GET",
			url,
			userAgent: headers.get("user-agent"),
		});
		const path = new URL(url).pathname.replace("/v2", "");
		const body = routes[path];
		if (body === undefined) {
			return Promise.resolve(new Response("{}", { status: 404 }));
		}
		return Promise.resolve(Response.json(body));
	}) as typeof fetch;
	return {
		client: new ModrinthClient({ fetch: fetchImpl, userAgent: "test-agent" }),
		requests,
	};
}

describe("player list parsing", () => {
	test("minecraft java ops / bans", () => {
		expect(
			parsePlayerList(
				"minecraft-java",
				"ops",
				JSON.stringify([{ level: 4, name: "Steve", uuid: "u-1" }])
			)
		).toEqual([{ detail: "op level 4", name: "Steve", uuid: "u-1" }]);
		expect(
			parsePlayerList(
				"minecraft-java",
				"banned",
				JSON.stringify([
					{
						expires: "forever",
						name: "Griefer",
						reason: "Griefing",
						uuid: "u-2",
					},
				])
			)
		).toEqual([{ detail: "Griefing", name: "Griefer", uuid: "u-2" }]);
		expect(parsePlayerList("minecraft-java", "ops", "")).toEqual([]);
		expect(() => parsePlayerList("minecraft-java", "ops", "{oops")).toThrow();
	});

	test("bedrock and source formats", () => {
		expect(
			parsePlayerList(
				"minecraft-bedrock",
				"permissions",
				JSON.stringify([{ permission: "operator", xuid: "123" }])
			)
		).toEqual([{ detail: "operator", name: "123", uuid: "123" }]);
		expect(
			parsePlayerList(
				"tf2",
				"banned",
				"banid 0 STEAM_0:1:1234\n// comment\nbanid 0 [U:1:99]\n"
			).map((e) => e.name)
		).toEqual(["STEAM_0:1:1234", "[U:1:99]"]);
	});
});

describe("modrinth client", () => {
	test("search maps hits, sends facets + user agent, caches", async () => {
		const { client, requests } = fakeModrinth({
			"/search": {
				hits: [
					{
						author: "EngineHub",
						categories: ["paper"],
						date_modified: "2026-01-02",
						description: "Edit",
						downloads: 10,
						follows: 2,
						icon_url: "",
						project_id: "P1",
						project_type: "mod",
						slug: "worldedit",
						title: "WorldEdit",
					},
				],
				limit: 20,
				offset: 0,
				total_hits: 1,
			},
		});
		const result = await client.search(target, { query: "edit" });
		expect(result.totalHits).toBe(1);
		expect(result.hits[0]).toMatchObject({
			iconUrl: null,
			projectId: "P1",
			title: "WorldEdit",
		});
		const url = new URL(requests[0]?.url ?? "");
		expect(JSON.parse(url.searchParams.get("facets") ?? "[]")).toContainEqual([
			"versions:1.21.4",
		]);
		expect(requests[0]?.userAgent).toBe("test-agent");
		await client.search(target, { query: "edit" });
		expect(requests).toHaveLength(1);
	});

	test("versions are sorted release-first, newest-first", () => {
		const versions = sortVersions([
			{ datePublished: "2026-03-01", versionType: "beta" },
			{ datePublished: "2026-01-01", versionType: "release" },
			{ datePublished: "2026-02-01", versionType: "release" },
		] as never[]);
		expect(
			versions.map((v) => (v as { datePublished: string }).datePublished)
		).toEqual(["2026-02-01", "2026-01-01", "2026-03-01"]);
	});

	test("install plan: newest compatible version, cdn allowlist", async () => {
		const { client } = fakeModrinth({
			"/project/P1": {
				id: "P1",
				project_type: "mod",
				slug: "we",
				title: "WorldEdit",
			},
			"/project/P1/version": [upstreamVersion()],
			"/version/EVIL": upstreamVersion({
				files: [
					{
						filename: "evil.jar",
						hashes: {},
						primary: true,
						size: 1,
						url: "https://evil.example/evil.jar",
					},
				],
				id: "EVIL",
			}),
			"/version/OLD": upstreamVersion({ game_versions: ["1.8"], id: "OLD" }),
		});
		const plan = await planModInstall(client, target, { projectId: "P1" });
		expect(plan.path).toBe("plugins/WorldEdit-7.4.jar");
		expect(plan.projectTitle).toBe("WorldEdit");
		await expect(
			planModInstall(client, target, { projectId: "P1", versionId: "EVIL" })
		).rejects.toMatchObject({ status: 400 });
		await expect(
			planModInstall(client, target, { projectId: "P1", versionId: "OLD" })
		).rejects.toMatchObject({ status: 400 });
	});

	test("compatibility + targets", () => {
		expect(
			isCompatible(
				{ gameVersions: ["1.21.4"], loaders: ["spigot"] } as never,
				target
			)
		).toBe(true);
		expect(
			isCompatible(
				{ gameVersions: ["1.21.4"], loaders: ["fabric"] } as never,
				target
			)
		).toBe(false);
		const vars = effectiveVariables({
			gameId: "minecraft-java",
			variables: new Map([["TYPE", "MODRINTH"]]),
		});
		expect(vars.TYPE).toBe("MODRINTH");
		expect(
			unsupportedReason({
				gameId: "minecraft-java",
				variables: new Map([["TYPE", "MODRINTH"]]),
			})
		).toBe("Mods are managed by the Modrinth modpack.");
	});
});

describe("lru cache", () => {
	test("expires and evicts", () => {
		let now = 0;
		const cache = new LruCache<number>(2, () => now);
		cache.set("a", 1, 100);
		cache.set("b", 2, 100);
		cache.get("a");
		cache.set("c", 3, 100);
		expect(cache.get("b")).toBeUndefined();
		expect(cache.get("a")).toBe(1);
		now = 200;
		expect(cache.get("a")).toBeUndefined();
	});
});
