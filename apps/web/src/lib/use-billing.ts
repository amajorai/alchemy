"use client";

import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";

/**
 * Whether Polar billing is on for this deployment. Free deployments
 * (`BILLING_MODE=disabled`) have no Polar customer or portal, so billing UI is hidden.
 */
export function useBillingEnabled(): boolean {
	const catalog = useQuery({
		queryFn: api.catalog,
		queryKey: queryKeys.catalog,
		staleTime: 5 * 60_000,
	});
	return catalog.data !== undefined && catalog.data.billingMode !== "free";
}
