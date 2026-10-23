import { GAME_LIST, type GameDefinition } from "@alchemy/shared/games";
import {
	LOCATION_LIST,
	type LocationId,
	PLAN_LIST,
	type Plan,
	planSupportsGame,
} from "@alchemy/shared/plans";
import { Hono } from "hono";

import type { AppConfig, BillingMode } from "../config";
import { createLogger, errorMessage } from "../lib/logger";
import { wakerLocations } from "../services/wakers";

const log = createLogger("routes.catalog");
const WAKER_LOCATIONS_TTL_MS = 30_000;

/** Public billing vocabulary (matches `GameServerDto.billing.mode`). */
export type PublicBillingMode = "subscription" | "usage" | "free";

export interface CatalogResponse {
	billingMode: PublicBillingMode;
	games: GameDefinition[];
	locations: typeof LOCATION_LIST;
	/** Plans that can run at least one game. */
	plans: (Plan & { supportedGames: string[] })[];
	/** Locations with a live waker VM (wake-on-connect available, F1). */
	wakerLocations?: LocationId[];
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
export function createCatalogRoutes(
	config: Pick<AppConfig, "billingMode" | "wakerServerIds" | "wakerToken">
) {
	const catalog = buildCatalog(config.billingMode);
	let wakers: { at: number; locations: LocationId[] } | null = null;
	const currentWakers = async (): Promise<LocationId[]> => {
		if (wakers && Date.now() - wakers.at < WAKER_LOCATIONS_TTL_MS) {
			return wakers.locations;
		}
		try {
			const locations = await wakerLocations(config);
			wakers = { at: Date.now(), locations };
			return locations;
		} catch (error) {
			log.warn("waker locations lookup failed", {
				error: errorMessage(error),
			});
			return wakers?.locations ?? [];
		}
	};
	const app = new Hono();
	app.get("/", async (c) => {
		c.header("Cache-Control", "public, max-age=60");
		return c.json({ ...catalog, wakerLocations: await currentWakers() });
	});
	return app;
}
