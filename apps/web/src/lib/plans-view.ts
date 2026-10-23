import type { GameDefinition } from "@alchemy/shared/games";
import {
	getPlan,
	type LocationId,
	PLAN_LIST,
	type Plan,
	type PlanId,
	planAvailableIn,
	planSupportsGame,
} from "@alchemy/shared/plans";

export type BillingMode = "subscription" | "usage" | "free";

/**
 * The plan marked "Popular" (v3 U1): the middle tier of the price-sorted
 * list, so the badge sits between the entry plan and the dedicated tiers.
 */
export function popularPlanId(plans: readonly Plan[] = PLAN_LIST): PlanId {
	const middle = plans[Math.floor((plans.length - 1) / 2)];
	if (!middle) {
		throw new Error("No plans configured");
	}
	return middle.id;
}

export const POPULAR_PLAN_ID: PlanId = popularPlanId();

/** Whether `plan` is the one plan recommended (star badge) for `game`. */
export function isRecommendedPlan(
	plan: Pick<Plan, "id">,
	game: Pick<GameDefinition, "recommendedPlan"> | undefined
): boolean {
	return Boolean(game && game.recommendedPlan === plan.id);
}

/**
 * The plan preselected in the deploy wizard for `game`: its recommended plan
 * when that plan runs the game (and is sold in `location`, if one is chosen),
 * otherwise the cheapest plan that does. Null when nothing fits.
 */
export function defaultPlanFor(
	game: GameDefinition,
	location: LocationId | null = null
): PlanId | null {
	const fits = (plan: Plan) =>
		planSupportsGame(plan, game) &&
		(location === null || planAvailableIn(plan, location));
	const recommended = getPlan(game.recommendedPlan);
	if (recommended && fits(recommended)) {
		return recommended.id;
	}
	return PLAN_LIST.find(fits)?.id ?? null;
}

/** Whether prices should be shown struck through as "Free during beta". */
export function isFreeBilling(mode: BillingMode | undefined): boolean {
	return mode === "free";
}

export const FREE_PRICE_LABEL = "Free during beta";
export const FREE_PRICE_NOTE = "No card required while we are in beta.";
