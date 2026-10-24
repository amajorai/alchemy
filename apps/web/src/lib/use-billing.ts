"use client";

import type { CatalogFeatures } from "@alchemy/shared/api";
import type { LocationId } from "@alchemy/shared/plans";
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

/** The public catalog (games, plans, locations, billing mode), cached for 5 min. */
export function useCatalog() {
	return useQuery({
		queryFn: api.catalog,
		queryKey: queryKeys.catalog,
		staleTime: 5 * 60_000,
	});
}

/**
 * Whether Polar billing is on for this deployment. Free deployments
 * (`BILLING_MODE=disabled`) have no Polar customer or portal, so billing UI is hidden.
 */
export function useBillingEnabled(): boolean {
	const catalog = useCatalog();
	return catalog.data !== undefined && catalog.data.billingMode !== "free";
}

/** Whether a wake-on-connect responder serves `location` (F1). */
export function useWakerAvailable(location: LocationId): boolean {
	const catalog = useCatalog();
	return catalog.data?.wakerLocations?.includes(location) ?? false;
}

/**
 * Live plan stock (v5 B3). Older APIs answer 404 and failures leave `data`
 * undefined: the wizard then treats every open pair as in stock and the
 * API's 409 `capacity_unavailable` is the backstop.
 */
export function usePlanAvailability() {
	return useQuery({
		queryFn: api.planAvailability,
		queryKey: queryKeys.planAvailability,
		retry: false,
		staleTime: 60_000,
	});
}

/** Every v4 platform service off: what older APIs (no `features`) imply. */
export const NO_FEATURES: CatalogFeatures = {
	curseforge: false,
	dnsZone: null,
	offsiteBackups: false,
	publicStatus: false,
	sftp: false,
	trial: false,
	turnstileSiteKey: null,
	vanityDomains: false,
};

/** Optional platform services (v4 `CatalogFeatures`); all off until the catalog loads. */
export function useFeatures(): CatalogFeatures {
	const catalog = useCatalog();
	return catalog.data?.features ?? NO_FEATURES;
}

/**
 * The signed-in user's account (v4 `GET /api/account`). Older APIs answer
 * 404, which leaves `data` undefined (no admin link, no trial).
 */
export function useAccount(enabled = true) {
	return useQuery({
		enabled,
		queryFn: api.account.get,
		queryKey: queryKeys.account,
		retry: false,
		staleTime: 60_000,
	});
}
