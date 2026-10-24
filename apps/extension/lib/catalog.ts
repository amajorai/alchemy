import type { GameDefinition, GameId } from "@alchemy/shared/games";
import type { Plan, PlanId } from "@alchemy/shared/plans";

/** Public billing vocabulary of `GET /api/catalog`. */
export type CatalogBillingMode = "subscription" | "usage" | "free";

/** The parts of `GET /api/catalog` the popup reads (types only: no zod in the popup). */
export interface CatalogBody {
	billingMode?: CatalogBillingMode;
	games?: Pick<GameDefinition, "id" | "name" | "recommendedPlan">[];
	plans?: (Pick<
		Plan,
		"id" | "name" | "priceHourlyCents" | "priceMonthlyCents" | "vcpu"
	> & {
		memoryMb: number;
		/** v5 B1: false for retired plans; absent from older APIs (= sold). */
		sellable?: boolean;
		supportedGames?: string[];
	})[];
	wakerLocations?: string[];
}

export interface GameOffer {
	gameId: GameId;
	gameName: string;
	planId: PlanId;
	planName: string;
	price: string;
	/** False when the catalog has no usable `recommendedPlan` (cheapest plan shown). */
	recommended: boolean;
	specs: string;
}

export const FREE_PRICE_LABEL = "Free during beta";

const TRAILING_ZEROS = /0+$/;
const MB_PER_GB = 1024;

function formatCents(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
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

type CatalogPlan = NonNullable<CatalogBody["plans"]>[number];

export function planPrice(plan: CatalogPlan, mode: CatalogBillingMode): string {
	switch (mode) {
		case "free":
			return FREE_PRICE_LABEL;
		case "usage":
			return `${formatRate(plan.priceHourlyCents)}/h`;
		default:
			return `${formatCents(plan.priceMonthlyCents)}/mo`;
	}
}

/** v5 B1: retired plans (`sellable: false`) are never offered. */
export function isOffered(plan: CatalogPlan): boolean {
	return plan.sellable !== false;
}

/**
 * One plan per catalog game (v3 U1; v5: plans on sale only): the game's `recommendedPlan` when the
 * catalog lists it as supporting the game, else the cheapest plan that
 * does (pre-v3 catalogs have no `recommendedPlan`). Games no plan runs are
 * left out.
 */
export function recommendedOffers(catalog: CatalogBody | null): GameOffer[] {
	const mode = catalog?.billingMode ?? "subscription";
	const plans = (catalog?.plans ?? [])
		.filter(isOffered)
		.sort(
			(a, b) =>
				a.priceMonthlyCents - b.priceMonthlyCents ||
				a.priceHourlyCents - b.priceHourlyCents
		);
	const offers: GameOffer[] = [];
	for (const game of catalog?.games ?? []) {
		const runs = plans.filter(
			(candidate) => candidate.supportedGames?.includes(game.id) ?? true
		);
		const plan =
			runs.find((candidate) => candidate.id === game.recommendedPlan) ??
			runs[0];
		if (plan) {
			offers.push({
				gameId: game.id,
				gameName: game.name,
				planId: plan.id,
				planName: plan.name,
				price: planPrice(plan, mode),
				recommended: plan.id === game.recommendedPlan,
				specs: `${plan.vcpu} vCPU · ${plan.memoryMb / MB_PER_GB} GB`,
			});
		}
	}
	return offers;
}

/** Deploy wizard deep link with the game and plan preselected (`/deploy?game=&plan=`). */
export function deployUrl(webUrl: string, offer: GameOffer): string {
	const params = new URLSearchParams({
		game: offer.gameId,
		plan: offer.planId,
	});
	return `${webUrl}/deploy?${params.toString()}`;
}
