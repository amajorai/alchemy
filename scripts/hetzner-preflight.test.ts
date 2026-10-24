import { describe, expect, test } from "bun:test";

import type { FetchLike } from "../packages/infra/src/hetzner-api";
import type { HetznerServerTypesResponse } from "../packages/shared/src/availability";
import {
	formatPreflight,
	preflightExitCode,
	preflightReport,
	runPreflight,
} from "./hetzner-preflight";

const NOW = new Date("2026-10-24T12:00:00Z");
const EU = ["fsn1", "nbg1", "hel1"] as const;

const type = (
	name: string,
	memory: number,
	stock: Partial<Record<string, boolean>>
) => ({
	deprecation: null,
	locations: EU.map((location) => ({
		available: stock[location] ?? true,
		deprecation: null,
		name: location,
	})),
	memory,
	name,
});

/** Every sellable type in stock everywhere, except where a test says otherwise. */
const fixture = (
	overrides: Partial<Record<string, Partial<Record<string, boolean>>>> = {}
): HetznerServerTypesResponse => ({
	server_types: [
		type("cx23", 4, overrides.cx23 ?? {}),
		type("cx33", 8, overrides.cx33 ?? {}),
		type("cx43", 16, overrides.cx43 ?? {}),
		type("cx53", 32, overrides.cx53 ?? {}),
		type("cpx12", 2, overrides.cpx12 ?? {}),
		type("cpx42", 16, overrides.cpx42 ?? {}),
		type("cpx62", 32, overrides.cpx62 ?? {}),
	],
});

describe("hetzner-preflight", () => {
	test("everything in stock passes", () => {
		const report = preflightReport(fixture(), NOW);
		expect(report.soldOut).toEqual([]);
		expect(report.plansWithoutStock).toEqual([]);
		expect(report.memoryDrift).toEqual([]);
		expect(report.available.spark).toEqual(["fsn1", "nbg1", "hel1"]);
		expect(report.wakers).toEqual([
			{
				candidates: ["cx23", "cpx12", "cpx22"],
				inStock: "cx23",
				location: "nbg1",
				zone: "eu-central",
			},
		]);
		expect(preflightExitCode(report, true)).toBe(0);
	});

	test("a sold-out pair is reported with its CPX wake fallback; --strict fails on it", () => {
		const report = preflightReport(
			fixture({ cpx42: { nbg1: true }, cx43: { nbg1: false } }),
			NOW
		);
		expect(report.soldOut).toEqual([
			{
				fallbackInStock: ["cpx42"],
				location: "nbg1",
				planId: "blaze",
				serverType: "cx43",
			},
		]);
		expect(report.available.blaze).toEqual(["fsn1", "hel1"]);
		expect(preflightExitCode(report, false)).toBe(0);
		expect(preflightExitCode(report, true)).toBe(1);
		expect(formatPreflight(report)).toContain(
			"blaze     nbg1  cx43   wake fallback in stock: cpx42"
		);
	});

	test("a sellable plan with no EU stock at all, or no waker type, fails", () => {
		const noColossus = preflightReport(
			fixture({ cx53: { fsn1: false, hel1: false, nbg1: false } }),
			NOW
		);
		expect(noColossus.plansWithoutStock).toEqual(["colossus"]);
		expect(preflightExitCode(noColossus, false)).toBe(1);
		expect(formatPreflight(noColossus)).toContain(
			"FAIL: no stock in any launch location for: colossus"
		);

		const noWaker = preflightReport(
			fixture({ cpx12: { nbg1: false }, cx23: { nbg1: false } }),
			NOW
		);
		expect(noWaker.wakers[0]?.inStock).toBeNull();
		expect(preflightExitCode(noWaker, false)).toBe(1);
	});

	test("a past unavailable_after counts as sold out", () => {
		const response = fixture();
		const [spark] = response.server_types;
		if (!spark) {
			throw new Error("fixture has no cx23");
		}
		spark.deprecation = {
			announced: "2026-01-01T00:00:00Z",
			unavailable_after: "2026-10-01T00:00:00Z",
		};
		const report = preflightReport(response, NOW);
		expect(report.plansWithoutStock).toContain("spark");
	});

	test("memory drift against the infra table fails", () => {
		const response = fixture();
		const cx33 = response.server_types[1] as { memory?: number };
		cx33.memory = 6;
		const report = preflightReport(response, NOW);
		expect(report.memoryDrift).toEqual([
			{ hetznerMb: 6144, tableMb: 8192, type: "cx33" },
		]);
		expect(preflightExitCode(report, false)).toBe(1);
	});

	test("runPreflight reads every page with the token and refuses without one", async () => {
		const seen: string[] = [];
		const all = fixture().server_types;
		const pages = [
			{
				meta: { pagination: { next_page: 2 } },
				server_types: all.slice(0, 3),
			},
			{ meta: { pagination: { next_page: null } }, server_types: all.slice(3) },
		];
		let page = 0;
		const fetchPages: FetchLike = (input, init) => {
			seen.push(`${input} ${init?.headers?.Authorization ?? ""}`);
			const body = pages[page];
			page += 1;
			return Promise.resolve(Response.json(body));
		};
		const result = await runPreflight({
			argv: ["--json"],
			env: { HCLOUD_TOKEN: "read-only" },
			fetch: fetchPages,
			now: NOW,
		});
		expect(result.exitCode).toBe(0);
		expect(seen).toHaveLength(2);
		expect(seen[0]).toContain("/v1/server_types");
		expect(seen[0]).toContain("Bearer read-only");
		expect(JSON.parse(result.output).ok).toBe(true);

		await expect(runPreflight({ argv: [], env: {} })).rejects.toThrow(
			"HCLOUD_TOKEN is required"
		);
		await expect(
			runPreflight({ argv: ["--nope"], env: { HCLOUD_TOKEN: "x" } })
		).rejects.toThrow('Unknown argument "--nope"');
	});
});
