import { GAME_LIST, type GameDefinition } from "@alchemy/shared/games";
import {
	LOCATION_LIST,
	PLAN_LIST,
	type Plan,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { Hono } from "hono";

import type { BillingMode } from "../config";

/** Public billing vocabulary (matches `GameServerDto.billing.mode`). */
export type PublicBillingMode = "subscription" | "usage" | "free";

export interface CatalogResponse {
	billingMode: PublicBillingMode;
	games: GameDefinition[];
	locations: typeof LOCATION_LIST;
	/** Plans that can run at least one game. */
	plans: (Plan & { supportedGames: string[] })[];
}

export function buildCatalog(billingMode: BillingMode): CatalogResponse {
	const plans = PLAN_LIST.map((plan) => ({
		...plan,
		supportedGames: GAME_LIST.filter((game) =>
			planSupportsGame(plan, game)
		).map((g) => g.id),
	}))
		.filter((plan) => plan.supportedGames.length > 0)
		.sort((a, b) => a.priceMonthlyCents - b.priceMonthlyCents);
	return {
		billingMode: billingMode === "disabled" ? "free" : billingMode,
		games: GAME_LIST,
		locations: LOCATION_LIST,
		plans,
	};
}

/** `GET /api/catalog` (public). */
export function createCatalogRoutes(billingMode: BillingMode) {
	const catalog = buildCatalog(billingMode);
	const app = new Hono();
	app.get("/", (c) => {
		c.header("Cache-Control", "public, max-age=300");
		return c.json(catalog);
	});
	return app;
}
