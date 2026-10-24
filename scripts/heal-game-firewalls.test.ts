import { describe, expect, test } from "bun:test";

import type { FetchLike } from "../packages/infra/src/hetzner-api";
import { runHeal } from "./heal-game-firewalls";

const page = { meta: { pagination: { next_page: null } } };

const hetzner =
	(postStatus: number): FetchLike =>
	(input, init) => {
		const { pathname } = new URL(input);
		if (init?.method === "POST") {
			return Promise.resolve(
				postStatus === 201
					? Response.json({ actions: [] }, { status: 201 })
					: new Response("gone", { status: postStatus })
			);
		}
		if (pathname === "/v1/firewalls") {
			return Promise.resolve(
				Response.json({
					...page,
					firewalls: [
						{
							applied_to: [],
							id: 5,
							labels: { "alchemy-game-cloud/game": "cs2" },
						},
					],
				})
			);
		}
		return Promise.resolve(
			Response.json({
				...page,
				servers: [{ id: 42, labels: { "alchemy-game-cloud/game": "cs2" } }],
			})
		);
	};

describe("heal-game-firewalls", () => {
	test("re-applies the shared Firewall and exits 0", async () => {
		const result = await runHeal({
			env: { HCLOUD_TOKEN: "customer" },
			fetch: hetzner(201),
		});
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("cs2:42");
	});

	test("a failed apply exits 1; a missing token throws", async () => {
		const result = await runHeal({
			env: { HCLOUD_TOKEN: "customer" },
			fetch: hetzner(404),
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("FAILED cs2:42");
		await expect(runHeal({ env: {} })).rejects.toThrow("HCLOUD_TOKEN");
	});
});
