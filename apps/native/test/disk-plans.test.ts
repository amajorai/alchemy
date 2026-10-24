/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { GAME_LIST, getGame } from "@alchemy/shared/games";
import { PLAN_LIST } from "@alchemy/shared/plans";

import {
	diskAlertCopy,
	diskAlertFromStats,
	resolveDiskAlert,
} from "../lib/disk";
import {
	FREE_PRICE_LABEL,
	formatRate,
	isRecommendedPlan,
	planPriceLabel,
	plansForGame,
	recommendedOffers,
	recommendedPlanFor,
} from "../lib/plans";

const GB = 1024 ** 3;
const MONTHLY_PRICE = /^\$\d+\.\d{2}\/mo$/;
const HOURLY_PRICE = /^\$\d+\.\d+\/h$/;

describe("disk alerts", () => {
	test("stats below every threshold show nothing", () => {
		expect(
			diskAlertFromStats({ diskTotalBytes: 100 * GB, diskUsedBytes: 50 * GB })
		).toBeNull();
		expect(
			diskAlertFromStats({ diskTotalBytes: 0, diskUsedBytes: 0 })
		).toBeNull();
		expect(diskAlertFromStats(null)).toBeNull();
	});

	test("stats map onto the highest reached level", () => {
		expect(
			diskAlertFromStats({ diskTotalBytes: 100 * GB, diskUsedBytes: 96 * GB })
		).toEqual({ level: 95, usedPct: 96 });
	});

	test("a disk frame wins over stats, and level null clears the banner", () => {
		const stats = { diskTotalBytes: 100 * GB, diskUsedBytes: 99 * GB };
		expect(
			resolveDiskAlert({ at: "t", level: null, usedPct: 82 }, stats)
		).toBeNull();
		expect(
			resolveDiskAlert({ at: "t", level: 85, usedPct: 86.04 }, stats)
		).toEqual({ level: 85, usedPct: 86 });
		expect(resolveDiskAlert(null, stats)?.level).toBe(98);
	});

	test("copy escalates with the level", () => {
		expect(diskAlertCopy({ level: 85, usedPct: 86 }).tone).toBe("warning");
		expect(diskAlertCopy({ level: 95, usedPct: 95.5 })).toMatchObject({
			title: "Disk 95.5% full",
			tone: "danger",
		});
		const full = diskAlertCopy({ level: 98, usedPct: 99 });
		expect(full.title).toBe("Disk full (99%)");
		expect(full.message).toContain("paused");
	});
});

describe("plans", () => {
	test("plans for a game keep the price order", () => {
		for (const game of GAME_LIST) {
			const prices = plansForGame(game.id).map(
				(plan) => plan.priceMonthlyCents
			);
			expect(prices).toEqual([...prices].sort((a, b) => a - b));
			expect(prices.length).toBeGreaterThan(0);
		}
		expect(plansForGame("unknown")).toEqual([]);
	});

	test("the recommended plan comes from the catalog and runs the game", () => {
		for (const game of GAME_LIST) {
			const plan = recommendedPlanFor(game.id);
			expect(plan?.id).toBe(game.recommendedPlan);
			if (!plan) {
				throw new Error(`no plan for ${game.id}`);
			}
			expect(plansForGame(game.id)).toContain(plan);
			expect(isRecommendedPlan(plan, game.id)).toBe(true);
		}
		expect(recommendedPlanFor("unknown")).toBeUndefined();
	});

	test("one offer per game", () => {
		const offers = recommendedOffers();
		expect(offers.map((offer) => offer.gameId)).toEqual(
			GAME_LIST.map((game) => game.id)
		);
		const [first] = GAME_LIST;
		expect(offers[0]?.gameName).toBe(getGame(first?.id ?? "")?.name ?? "");
	});

	test("prices follow the billing mode", () => {
		const [plan] = PLAN_LIST;
		if (!plan) {
			throw new Error("no plans");
		}
		expect(planPriceLabel(plan, "free")).toBe(FREE_PRICE_LABEL);
		expect(planPriceLabel(plan, "subscription")).toMatch(MONTHLY_PRICE);
		expect(planPriceLabel(plan, "usage")).toMatch(HOURLY_PRICE);
		expect(formatRate(1.25)).toBe("$0.0125");
		expect(formatRate(250)).toBe("$2.50");
	});
});
