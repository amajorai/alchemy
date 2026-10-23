/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { GAME_LIST } from "@alchemy/shared/games";
import { PLAN_LIST, planSupportsGame } from "@alchemy/shared/plans";

import {
	type CatalogBody,
	deployUrl,
	FREE_PRICE_LABEL,
	formatRate,
	recommendedOffers,
} from "../lib/catalog";
import { type JobRow, jobLine, latestJob, toJobRow } from "../lib/jobs";

const job = {
	action: "deploy",
	attempts: 1,
	createdAt: "2026-10-01T10:00:00.000Z",
	finishedAt: null,
	id: "j1",
	serverId: "s1",
	startedAt: null,
	status: "running",
};

describe("jobs", () => {
	test("keeps only summary fields, even from pre-v3 DTOs", () => {
		const row = toJobRow({ ...job, error: "boom", log: "raw", logTail: "raw" });
		expect(row).toEqual({
			action: "deploy",
			attempts: 1,
			createdAt: job.createdAt,
			id: "j1",
			status: "running",
		});
		expect(toJobRow({ ...job, status: "weird" })).toBeNull();
		expect(toJobRow({ ...job, action: "explode" })).toBeNull();
		expect(toJobRow(null)).toBeNull();
	});

	test("ignores unknown error classes", () => {
		expect(
			toJobRow({ ...job, errorClass: "mystery", status: "failed" })
		).not.toHaveProperty("errorClass");
	});

	test("latestJob picks the newest valid job", () => {
		expect(
			latestJob({
				jobs: [
					job,
					{
						...job,
						createdAt: "2026-10-03T00:00:00.000Z",
						id: "bad",
						status: 1,
					},
					{ ...job, createdAt: "2026-10-02T00:00:00.000Z", id: "j2" },
				],
			})?.id
		).toBe("j2");
		expect(latestJob({ jobs: [] })).toBeNull();
		expect(latestJob("nope")).toBeNull();
	});

	test("status lines", () => {
		const row: JobRow = {
			action: "deploy",
			attempts: 1,
			createdAt: job.createdAt,
			id: "j1",
			status: "running",
		};
		expect(jobLine({ ...row, attempts: 2 })).toBe("Deploy running (attempt 2)");
		expect(
			jobLine({
				...row,
				errorClass: "timeout",
				status: "failed",
			})
		).toBe("Deploy failed: The server did not come online in time.");
		expect(jobLine({ ...row, action: "wake", status: "succeeded" })).toBe(
			"Wake done"
		);
	});
});

function catalog(overrides: Partial<CatalogBody> = {}): CatalogBody {
	return {
		billingMode: "subscription",
		games: GAME_LIST,
		plans: [...PLAN_LIST].reverse().map((plan) => ({
			...plan,
			supportedGames: GAME_LIST.filter((game) =>
				planSupportsGame(plan, game)
			).map((game) => game.id),
		})),
		wakerLocations: [],
		...overrides,
	};
}

describe("recommended offers", () => {
	test("one recommended plan per game with its monthly price", () => {
		const offers = recommendedOffers(catalog());
		expect(offers.map((offer) => offer.gameId)).toEqual(
			GAME_LIST.map((game) => game.id)
		);
		for (const offer of offers) {
			const game = GAME_LIST.find((candidate) => candidate.id === offer.gameId);
			expect(offer.planId).toBe(game?.recommendedPlan ?? "spark");
			expect(offer.recommended).toBe(true);
			expect(offer.price.endsWith("/mo")).toBe(true);
		}
	});

	test("falls back to the cheapest supported plan for pre-v3 catalogs", () => {
		const games = GAME_LIST.map(({ id, name }) => ({ id, name }));
		const offers = recommendedOffers(
			catalog({ games: games as CatalogBody["games"] })
		);
		const cs2 = offers.find((offer) => offer.gameId === "cs2");
		const cheapest = PLAN_LIST.find((plan) => {
			const game = GAME_LIST.find((candidate) => candidate.id === "cs2");
			return game ? planSupportsGame(plan, game) : false;
		});
		expect(cs2?.planId).toBe(cheapest?.id ?? "spark");
		expect(cs2?.recommended).toBe(false);
	});

	test("billing mode decides the price label", () => {
		const [free] = recommendedOffers(catalog({ billingMode: "free" }));
		expect(free?.price).toBe(FREE_PRICE_LABEL);
		const [usage] = recommendedOffers(catalog({ billingMode: "usage" }));
		expect(usage?.price.endsWith("/h")).toBe(true);
		expect(formatRate(0.5)).toBe("$0.005");
	});

	test("empty or missing catalogs give no offers", () => {
		expect(recommendedOffers(null)).toEqual([]);
		expect(recommendedOffers({})).toEqual([]);
	});

	test("deploy links preselect game and plan", () => {
		const [offer] = recommendedOffers(catalog());
		if (!offer) {
			throw new Error("no offer");
		}
		expect(deployUrl("https://app.example.com", offer)).toBe(
			`https://app.example.com/deploy?game=${offer.gameId}&plan=${offer.planId}`
		);
	});
});
