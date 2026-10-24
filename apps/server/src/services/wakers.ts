import {
	WakerNode,
	type WakerNodeFields,
} from "@alchemy/db/models/waker-node.model";
import {
	type LocationId,
	LocationIdSchema,
	networkZoneOf,
} from "@alchemy/shared/plans";
import { WAKER_STALE_AFTER_MS } from "@alchemy/shared/waker";

import type { AppConfig } from "../config";

/** A registered node with a real Hetzner id ("0" / blank means unknown). */
const KNOWN_SERVER_ID = { $regex: /^[1-9]\d{0,11}$/ };

/**
 * Hetzner id of the waker VM serving `location` (F1): the operator
 * override (`WAKER_SERVER_IDS`) first, else a waker that called in within
 * WAKER_STALE_AFTER_MS. Null when the location has no live waker.
 */
export async function resolveWakerServerId(
	config: Pick<AppConfig, "wakerServerIds" | "wakerToken">,
	location: string,
	now = new Date()
): Promise<string | null> {
	const parsed = LocationIdSchema.safeParse(location);
	if (!(parsed.success && config.wakerToken)) {
		return null;
	}
	const override = config.wakerServerIds[parsed.data];
	if (override) {
		return override;
	}
	// v5 H5: one waker serves its whole network zone (same location first).
	const zone = zoneLocations(parsed.data);
	for (const candidate of zone) {
		const zoneOverride = config.wakerServerIds[candidate];
		if (zoneOverride) {
			return zoneOverride;
		}
	}
	const nodes = await WakerNode.find({
		hetznerServerId: KNOWN_SERVER_ID,
		lastSeenAt: { $gt: new Date(now.getTime() - WAKER_STALE_AFTER_MS) },
		location: { $in: zone },
	})
		.lean<WakerNodeFields[]>()
		.exec();
	const node =
		nodes.find((entry) => entry.location === parsed.data) ?? nodes[0];
	return node?.hetznerServerId ?? null;
}

/** `location` first, then the other locations of its network zone (v5 H5). */
export function zoneLocations(location: LocationId): LocationId[] {
	const zone = networkZoneOf(location);
	return [
		location,
		...LocationIdSchema.options.filter(
			(other) => other !== location && networkZoneOf(other) === zone
		),
	];
}

/** Locations with a live waker (or an operator override). */
export async function wakerLocations(
	config: Pick<AppConfig, "wakerServerIds" | "wakerToken">,
	now = new Date()
): Promise<LocationId[]> {
	if (!config.wakerToken) {
		return [];
	}
	const fresh = await WakerNode.find({
		hetznerServerId: KNOWN_SERVER_ID,
		lastSeenAt: { $gt: new Date(now.getTime() - WAKER_STALE_AFTER_MS) },
	})
		.select({ location: 1 })
		.lean<Pick<WakerNodeFields, "location">[]>()
		.exec();
	const served = [
		...(Object.keys(config.wakerServerIds) as LocationId[]),
		...fresh.map((node) => node.location),
	];
	// v5 H5: a waker serves every location of its network zone.
	const locations = new Set<LocationId>();
	for (const location of served) {
		for (const covered of zoneLocations(location)) {
			locations.add(covered);
		}
	}
	return [...locations].sort();
}
