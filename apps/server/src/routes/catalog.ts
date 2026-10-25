import {
	type CatalogFeatures,
	CLIENT_CAPABILITIES_HEADER,
} from "@alchemy/shared/api";
import { GAME_LIST, type GameDefinition } from "@alchemy/shared/games";
import { LEGAL_VERSION } from "@alchemy/shared/legal";
import {
	LOCATION_LIST,
	type LocationId,
	PLAN_LIST,
	type Plan,
	planSupportsGame,
	STATIC_IP_ADDON,
} from "@alchemy/shared/plans";
import { MinecraftVersionsQuerySchema } from "@alchemy/shared/versions";
import { Hono } from "hono";

import type { AppConfig, BillingMode } from "../config";
import {
	currentClientCapabilities,
	plansForClient,
} from "../lib/client-capabilities";
import { createLogger, errorMessage } from "../lib/logger";
import { readQuery } from "../lib/validate";
import type { VersionCatalog } from "../services/versions";
import { wakerLocations } from "../services/wakers";

const log = createLogger("routes.catalog");
const WAKER_LOCATIONS_TTL_MS = 30_000;

/** Public billing vocabulary (matches `GameServerDto.billing.mode`). */
export type PublicBillingMode = "subscription" | "usage" | "free";

export interface CatalogResponse {
	billingMode: PublicBillingMode;
	/** v4: optional platform services (clients hide what is off). */
	features?: CatalogFeatures;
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

type CatalogConfig = Pick<
	AppConfig,
	| "backupS3"
	| "billingMode"
	| "curseforgeApiKey"
	| "dnsZone"
	| "googleApiKey"
	| "polarProducts"
	| "stableIp"
	| "support"
	| "trialEnabled"
	| "turnstile"
	| "wakerServerIds"
	| "wakerToken"
>;

/**
 * v5 B2: the Static IP add-on can be bought: the platform runs Floating
 * IPs, and subscription billing has its Polar product.
 */
export function staticIpAddonOffered(
	config: Pick<CatalogConfig, "billingMode" | "polarProducts" | "stableIp">
): boolean {
	if (!config.stableIp) {
		return false;
	}
	return (
		config.billingMode !== "subscription" ||
		Boolean(config.polarProducts[STATIC_IP_ADDON.polarSlug])
	);
}

/** `CatalogResponse.features` (v4, v5 additions). */
export function catalogFeatures(config: CatalogConfig): CatalogFeatures {
	return {
		// v7: the AI assistant is configured (GOOGLE_GENERATIVE_AI_API_KEY).
		assistant: config.googleApiKey !== null,
		curseforge: config.curseforgeApiKey !== null,
		dnsZone: config.dnsZone,
		legalVersion: LEGAL_VERSION,
		offsiteBackups: config.backupS3 !== null,
		publicStatus: config.dnsZone !== null,
		sftp: true,
		staticIpAddon: staticIpAddonOffered(config),
		statusPageUrl: config.support.statusPageUrl,
		supportDiscordUrl: config.support.discordUrl,
		supportEmail: config.support.email,
		trial: config.trialEnabled,
		turnstileSiteKey: config.turnstile.secretKey
			? config.turnstile.siteKey
			: null,
		vanityDomains: config.dnsZone !== null,
		waitlist: true,
	};
}

/** `GET /api/catalog` (public) and `GET /api/catalog/minecraft/versions` (F7). */
export function createCatalogRoutes(
	config: CatalogConfig,
	versions?: VersionCatalog
) {
	const catalog = {
		...buildCatalog(config.billingMode),
		features: catalogFeatures(config),
	};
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
		c.header("Vary", CLIENT_CAPABILITIES_HEADER);
		// v5: pre-v5 clients parse plan ids strictly (no Colossus for them).
		const plans = plansForClient(catalog.plans, currentClientCapabilities());
		return c.json({
			...catalog,
			plans,
			wakerLocations: await currentWakers(),
		});
	});
	if (versions) {
		app.get("/minecraft/versions", async (c) => {
			const { snapshots, type } = readQuery(c, MinecraftVersionsQuerySchema);
			c.header("Cache-Control", "public, max-age=300");
			return c.json(await versions.list(type, snapshots));
		});
	}
	return app;
}
