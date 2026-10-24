import { useEffect, useSyncExternalStore } from "react";

import { api } from "@/lib/api";
import type { BillingModeView } from "@/lib/plans";

/** Matches the catalog route's `Cache-Control: max-age=60`. */
const CATALOG_TTL_MS = 60_000;

interface WakerLocationsCache {
	/** Undefined until the catalog has loaded once. */
	billingMode: BillingModeView | undefined;
	fetchedAt: number;
	inFlight: Promise<void> | null;
	/** Undefined until the catalog has loaded once. */
	locations: string[] | undefined;
}

const cache: WakerLocationsCache = {
	billingMode: undefined,
	fetchedAt: 0,
	inFlight: null,
	locations: undefined,
};
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot(): string[] | undefined {
	return cache.locations;
}

function getBillingModeSnapshot(): BillingModeView | undefined {
	return cache.billingMode;
}

/** Fetch the catalog unless a fresh copy is cached or a fetch is running. */
function refreshWakerLocations(): Promise<void> {
	const fresh =
		cache.locations !== undefined &&
		Date.now() - cache.fetchedAt < CATALOG_TTL_MS;
	if (fresh) {
		return Promise.resolve();
	}
	if (cache.inFlight) {
		return cache.inFlight;
	}
	cache.inFlight = (async () => {
		try {
			const catalog = await api.getCatalog();
			cache.locations = catalog?.wakerLocations ?? [];
			cache.billingMode = catalog?.billingMode ?? "subscription";
			cache.fetchedAt = Date.now();
			for (const listener of listeners) {
				listener();
			}
		} catch {
			// Keep the last known list; an unknown list reads as "no waker".
		} finally {
			cache.inFlight = null;
		}
	})();
	return cache.inFlight;
}

/**
 * Locations with a live waker VM (`CatalogResponse.wakerLocations`, F1),
 * shared across screens and refreshed at most once a minute. `undefined`
 * until the public catalog has loaded.
 */
export function useWakerLocations(): string[] | undefined {
	const locations = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	useEffect(() => {
		refreshWakerLocations();
	}, []);
	return locations;
}

/**
 * The platform's public billing mode from the catalog (v3 U1: "free" shows
 * "Free during beta" instead of prices). `undefined` until it has loaded.
 */
export function useCatalogBillingMode(): BillingModeView | undefined {
	const mode = useSyncExternalStore(
		subscribe,
		getBillingModeSnapshot,
		getBillingModeSnapshot
	);
	useEffect(() => {
		refreshWakerLocations();
	}, []);
	return mode;
}
