import {
	WakerNode,
	type WakerNodeFields,
} from "@alchemy/db/models/waker-node.model";
import { type LocationId, LocationIdSchema } from "@alchemy/shared/plans";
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
	const node = await WakerNode.findOne({
		hetznerServerId: KNOWN_SERVER_ID,
		lastSeenAt: { $gt: new Date(now.getTime() - WAKER_STALE_AFTER_MS) },
		location: parsed.data,
	})
		.lean<WakerNodeFields>()
		.exec();
	return node?.hetznerServerId ?? null;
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
	const locations = new Set<LocationId>(
		Object.keys(config.wakerServerIds) as LocationId[]
	);
	for (const node of fresh) {
		locations.add(node.location);
	}
	return [...locations].sort();
}
