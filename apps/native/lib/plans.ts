import { GAME_LIST, type GameId, getGame } from "@alchemy/shared/games";
import {
	formatCents,
	getPlan,
	type Plan,
	type PlanId,
	planSupportsGame,
	SELLABLE_PLAN_LIST,
} from "@alchemy/shared/plans";

/** `GameServerDto.billing.mode` / `CatalogResponse.billingMode`. */
export type BillingModeView = "subscription" | "usage" | "free";

export const FREE_PRICE_LABEL = "Free during beta";

const TRAILING_ZEROS = /0+$/;
const MB_PER_GB = 1024;

/**
 * Plans on sale that run `gameId`, cheapest first (v3 U1; v5 B1: retired
 * plans such as Inferno and Titan are never offered).
 */
export function plansForGame(gameId: GameId | string): Plan[] {
	const game = getGame(gameId);
	if (!game) {
		return [];
	}
	return SELLABLE_PLAN_LIST.filter((plan) => planSupportsGame(plan, game));
}

/**
 * Plans shown on a server: the plans on sale for its game plus its current
 * plan when that one is retired (existing customers keep it), cheapest
 * first.
 */
export function plansForServer(
	gameId: GameId | string,
	currentPlanId: PlanId | string | null
): Plan[] {
	const offered = plansForGame(gameId);
	const current = currentPlanId ? getPlan(currentPlanId) : undefined;
	if (!current || offered.some((plan) => plan.id === current.id)) {
		return offered;
	}
	return [...offered, current].sort(
		(a, b) =>
			a.priceMonthlyCents - b.priceMonthlyCents ||
			a.priceHourlyCents - b.priceHourlyCents
	);
}

/**
 * The plan recommended for `gameId` (`game.recommendedPlan`), or the
 * cheapest plan on sale that runs the game when the recommendation is
 * retired or does not run it.
 */
export function recommendedPlanFor(gameId: GameId | string): Plan | undefined {
	const game = getGame(gameId);
	if (!game) {
		return;
	}
	const recommended = getPlan(game.recommendedPlan);
	if (recommended?.sellable && planSupportsGame(recommended, game)) {
		return recommended;
	}
	return SELLABLE_PLAN_LIST.find((plan) => planSupportsGame(plan, game));
}

export function isRecommendedPlan(
	plan: Pick<Plan, "id">,
	gameId: GameId | string
): boolean {
	return recommendedPlanFor(gameId)?.id === plan.id;
}

/** Dollars for (possibly fractional) cent amounts, e.g. 1.25 → "$0.0125". */
export function formatRate(cents: number): string {
	if (cents >= 100 || Number.isInteger(cents)) {
		return formatCents(cents);
	}
	const dollars = (cents / 100).toFixed(5).replace(TRAILING_ZEROS, "");
	const [whole, fraction = ""] = dollars.split(".");
	return `$${whole}.${fraction.padEnd(2, "0")}`;
}

/** Price of a plan in the given billing mode. */
export function planPriceLabel(plan: Plan, mode: BillingModeView): string {
	switch (mode) {
		case "free":
			return FREE_PRICE_LABEL;
		case "usage":
			return `${formatRate(plan.priceHourlyCents)}/h`;
		default:
			return `${formatCents(plan.priceMonthlyCents)}/mo`;
	}
}

export function planSpecs(plan: Plan): string {
	const memoryGb = plan.memoryMb / MB_PER_GB;
	return `${plan.vcpu} ${plan.dedicatedCpu ? "dedicated " : ""}vCPU · ${memoryGb} GB RAM · ${plan.volumeGb} GB`;
}

export interface GameOffer {
	gameId: GameId;
	gameName: string;
	plan: Plan;
}

/** One recommended plan per catalog game, in catalog order. */
export function recommendedOffers(): GameOffer[] {
	const offers: GameOffer[] = [];
	for (const game of GAME_LIST) {
		const plan = recommendedPlanFor(game.id);
		if (plan) {
			offers.push({ gameId: game.id, gameName: game.name, plan });
		}
	}
	return offers;
}
