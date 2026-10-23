"use client";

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
