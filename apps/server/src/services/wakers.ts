import { GameServer } from "@alchemy/db/models/game-server.model";
import {
	WakerNode,
	type WakerNodeFields,
} from "@alchemy/db/models/waker-node.model";
import type { ServerStatus } from "@alchemy/shared/api";
import type { WakerLoad } from "@alchemy/shared/availability";
import {
	type LocationId,
	LocationIdSchema,
	networkZoneOf,
} from "@alchemy/shared/plans";
import { WAKER_STALE_AFTER_MS } from "@alchemy/shared/waker";
import mongoose from "mongoose";

import type { AppConfig } from "../config";
import { createLogger } from "../lib/logger";

const log = createLogger("wakers");

/** A registered node with a real Hetzner id ("0" / blank means unknown). */
const KNOWN_SERVER_ID = { $regex: /^[1-9]\d{0,11}$/ };

/**
 * Floating IPs the control plane routes to one waker at most. Hetzner
 * routes at most 20 Floating IPs to one server; 2 stay free as headroom
 * (a re-hibernate in flight, an operator's manual assignment).
 */
export const MAX_IPS_PER_WAKER = 18;

/**
 * Statuses whose Floating IP counts against its waker. `suspended` keeps
 * its IP routed to the waker too (the waker answers "suspended").
 */
export const WAKER_PINNED_STATUSES: readonly ServerStatus[] = [
	"hibernating",
	"hibernated",
	"waking",
	"suspended",
];

/** One operator alert per network zone within this window. */
export const WAKERS_FULL_ALERT_INTERVAL_MS = 60 * 60_000;

type WakerConfig = Pick<AppConfig, "wakerServerIds" | "wakerToken">;

/** A waker that may take hibernated servers of a zone. */
export interface WakerCandidate {
	/** Where the id came from (the operator override wins). */
	from: "override" | "node";
	location: LocationId;
	serverId: string;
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

/** Fresh registered wakers (called in within WAKER_STALE_AFTER_MS). */
async function freshNodes(
	locations: readonly LocationId[] | null,
	now: Date
): Promise<Pick<WakerNodeFields, "hetznerServerId" | "location">[]> {
	return await WakerNode.find({
		hetznerServerId: KNOWN_SERVER_ID,
		lastSeenAt: { $gt: new Date(now.getTime() - WAKER_STALE_AFTER_MS) },
		...(locations ? { location: { $in: locations } } : {}),
	})
		.select({ hetznerServerId: 1, location: 1 })
		.lean<Pick<WakerNodeFields, "hetznerServerId" | "location">[]>()
		.exec();
}

/**
 * v5 migration (wakers moved into the customer project): a
 * `WAKER_SERVER_IDS` entry is stale when its network zone has fresh
 * registered wakers and none of them reports that id (the old Platform
 * wakers were replaced by CustomerBase ones, which may sit in fewer
 * locations: `<zone>:1` declares one). An override only stands in for a
 * zone without registered wakers, or names one of them. Stale entries are
 * ignored (logged once per entry); clear them from the API env.
 */
export function effectiveWakerOverrides(
	overrides: Partial<Record<LocationId, string>>,
	nodes: readonly Pick<WakerNodeFields, "hetznerServerId" | "location">[]
): Partial<Record<LocationId, string>> {
	const out: Partial<Record<LocationId, string>> = {};
	for (const [location, id] of Object.entries(overrides) as [
		LocationId,
		string,
	][]) {
		const zone = networkZoneOf(location);
		const zoneIds = nodes
			.filter((entry) => networkZoneOf(entry.location) === zone)
			.map((entry) => entry.hetznerServerId);
		if (zoneIds.length > 0 && !zoneIds.includes(id)) {
			warnStaleOverride(location, id, zoneIds.join(","));
			continue;
		}
		out[location] = id;
	}
	return out;
}

const warnedOverrides = new Set<string>();

function warnStaleOverride(
	location: LocationId,
	id: string,
	registered: string
): void {
	const key = `${location}:${id}:${registered}`;
	if (warnedOverrides.has(key)) {
		return;
	}
	warnedOverrides.add(key);
	log.warn("stale WAKER_SERVER_IDS entry ignored; remove it from the API env", {
		location,
		override: id,
		registered,
	});
}

/**
 * Wakers that may serve `location` (v5 H5: its whole network zone): the
 * operator overrides first (`location` first, stale entries dropped),
 * then the fresh registered nodes (`location` first). Deduplicated.
 */
export async function wakerCandidates(
	config: WakerConfig,
	location: LocationId,
	now = new Date()
): Promise<WakerCandidate[]> {
	if (!config.wakerToken) {
		return [];
	}
	const zone = zoneLocations(location);
	const nodes = await freshNodes(zone, now);
	const overrides = effectiveWakerOverrides(config.wakerServerIds, nodes);
	const candidates: WakerCandidate[] = [];
	const seen = new Set<string>();
	const add = (candidate: WakerCandidate) => {
		if (!seen.has(candidate.serverId)) {
			seen.add(candidate.serverId);
			candidates.push(candidate);
		}
	};
	for (const candidate of zone) {
		const id = overrides[candidate];
		if (id) {
			add({ from: "override", location: candidate, serverId: id });
		}
	}
	for (const candidate of zone) {
		for (const node of nodes) {
			if (node.location === candidate) {
				add({
					from: "node",
					location: node.location,
					serverId: node.hetznerServerId,
				});
			}
		}
	}
	return candidates;
}

/**
 * A waker reservation (`wakerReservedId`) stops counting after this long:
 * a hibernate job that crashed without clearing it no longer holds a slot.
 */
export const WAKER_RESERVATION_TTL_MS = 2 * 60 * 60_000;

/**
 * Floating IPs routed to each of `serverIds` (servers in
 * {@link WAKER_PINNED_STATUSES}), optionally not counting `exclude` (the
 * server being re-hibernated: its own IP moves, it does not add one).
 * A hibernate in flight counts against the waker it reserved as well as
 * the one it is still pinned to (the IP moves only when the job lands).
 */
export async function wakerAssignmentCounts(
	serverIds: readonly string[],
	exclude?: string | null,
	now = new Date()
): Promise<Map<string, number>> {
	const counts = new Map<string, number>(serverIds.map((id) => [id, 0]));
	if (serverIds.length === 0) {
		return counts;
	}
	const ids = [...serverIds];
	const cutoff = new Date(now.getTime() - WAKER_RESERVATION_TTL_MS);
	const match: Record<string, unknown> = {
		$or: [
			{ wakerServerId: { $in: ids } },
			{ wakerReservedAt: { $gt: cutoff }, wakerReservedId: { $in: ids } },
		],
		deletedAt: null,
		status: { $in: WAKER_PINNED_STATUSES },
	};
	if (exclude && mongoose.isValidObjectId(exclude)) {
		match._id = { $ne: new mongoose.Types.ObjectId(exclude) };
	}
	const rows = await GameServer.aggregate<{ _id: string; count: number }>([
		{ $match: match },
		{
			$project: {
				wakers: {
					$setUnion: [
						{
							$cond: [
								{ $ifNull: ["$wakerServerId", false] },
								["$wakerServerId"],
								[],
							],
						},
						{
							$cond: [
								{
									$and: [
										{ $ifNull: ["$wakerReservedId", false] },
										{ $gt: ["$wakerReservedAt", cutoff] },
									],
								},
								["$wakerReservedId"],
								[],
							],
						},
					],
				},
			},
		},
		{ $unwind: "$wakers" },
		{ $match: { wakers: { $in: ids } } },
		{ $group: { _id: "$wakers", count: { $sum: 1 } } },
	]).exec();
	for (const row of rows) {
		counts.set(row._id, row.count);
	}
	return counts;
}

/**
 * Clear the waker reservation of a server whose provision job ended (the
 * success already stored `wakerServerId`; a failure frees the slot).
 */
export async function releaseWakerReservation(serverId: string): Promise<void> {
	if (!mongoose.isValidObjectId(serverId)) {
		return;
	}
	await GameServer.updateOne(
		{ _id: serverId, wakerReservedId: { $ne: null } },
		{ $set: { wakerReservedAt: null, wakerReservedId: null } }
	).exec();
}

/** Waker resolution of one network zone runs one at a time (in process). */
const zoneLocks = new Map<string, Promise<unknown>>();

async function withZoneLock<T>(zone: string, fn: () => Promise<T>): Promise<T> {
	const previous = zoneLocks.get(zone) ?? Promise.resolve();
	const run = previous.then(fn, fn);
	const settled = run.catch(() => undefined);
	zoneLocks.set(zone, settled);
	try {
		return await run;
	} finally {
		if (zoneLocks.get(zone) === settled) {
			zoneLocks.delete(zone);
		}
	}
}

/** Called once per zone and alert window when every waker is full. */
export type WakersFullAlert = (info: {
	location: LocationId;
	wakers: { assigned: number; serverId: string }[];
	zone: string;
}) => void;

const lastFullAlert = new Map<string, number>();

/**
 * Hetzner id of the waker a hibernating server of `location` is routed to
 * (F1, v5 H5): the least-loaded live waker of its network zone (operator
 * overrides first, then fresh `WakerNode`s; ties keep that order) with
 * fewer than {@link MAX_IPS_PER_WAKER} Floating IPs. Null when the zone
 * has no live waker, or when every one is full: the hibernate then goes
 * ahead without wake-on-connect and operators are alerted (log, plus
 * `onFull` at most once per zone per hour). With `serverId`, the choice
 * is reserved on that server (`wakerReservedId`) until its job ends.
 */
export async function resolveWakerServerId(
	config: WakerConfig,
	location: string,
	now = new Date(),
	options: { onFull?: WakersFullAlert; serverId?: string | null } = {}
): Promise<string | null> {
	const parsed = LocationIdSchema.safeParse(location);
	if (!(parsed.success && config.wakerToken)) {
		return null;
	}
	const { data } = parsed;
	// Concurrent hibernates of a zone resolve one after another, each seeing
	// the reservations of the ones before it.
	return await withZoneLock(networkZoneOf(data), () =>
		resolveAndReserve(config, data, now, options)
	);
}

async function resolveAndReserve(
	config: WakerConfig,
	location: LocationId,
	now: Date,
	options: { onFull?: WakersFullAlert; serverId?: string | null }
): Promise<string | null> {
	const candidates = await wakerCandidates(config, location, now);
	if (candidates.length === 0) {
		return null;
	}
	const counts = await wakerAssignmentCounts(
		candidates.map((candidate) => candidate.serverId),
		options.serverId,
		now
	);
	let best: { count: number; serverId: string } | null = null;
	for (const candidate of candidates) {
		const count = counts.get(candidate.serverId) ?? 0;
		if (count < MAX_IPS_PER_WAKER && (best === null || count < best.count)) {
			best = { count, serverId: candidate.serverId };
		}
	}
	const { serverId } = options;
	if (serverId && mongoose.isValidObjectId(serverId)) {
		await GameServer.updateOne(
			{ _id: serverId },
			{
				$set: {
					wakerReservedAt: best ? now : null,
					wakerReservedId: best?.serverId ?? null,
				},
			}
		).exec();
	}
	if (best) {
		return best.serverId;
	}
	alertWakersFull(location, candidates, counts, now, options.onFull);
	return null;
}

function alertWakersFull(
	location: LocationId,
	candidates: readonly WakerCandidate[],
	counts: Map<string, number>,
	now: Date,
	onFull: WakersFullAlert | undefined
): void {
	const zone = networkZoneOf(location);
	const wakers = candidates.map((candidate) => ({
		assigned: counts.get(candidate.serverId) ?? 0,
		serverId: candidate.serverId,
	}));
	log.error(
		"every waker of the zone is full; hibernating without wake-on-connect",
		{ location, max: MAX_IPS_PER_WAKER, wakers, zone }
	);
	const last = lastFullAlert.get(zone) ?? 0;
	if (now.getTime() - last < WAKERS_FULL_ALERT_INTERVAL_MS) {
		return;
	}
	lastFullAlert.set(zone, now.getTime());
	onFull?.({ location, wakers, zone });
}

/** Test seam: forget the alert throttle. */
export function resetWakerAlerts(): void {
	lastFullAlert.clear();
	warnedOverrides.clear();
}

/**
 * Load of every live waker (fresh nodes and effective overrides) for the
 * capacity gauge: Floating IPs routed to it against
 * {@link MAX_IPS_PER_WAKER}.
 */
export async function wakerLoads(
	config: WakerConfig,
	now = new Date()
): Promise<WakerLoad[]> {
	if (!config.wakerToken) {
		return [];
	}
	const nodes = await freshNodes(null, now);
	const overrides = effectiveWakerOverrides(config.wakerServerIds, nodes);
	const entries = new Map<
		string,
		{ from: WakerCandidate["from"]; location: LocationId }
	>();
	for (const [location, id] of Object.entries(overrides) as [
		LocationId,
		string,
	][]) {
		entries.set(id, { from: "override", location });
	}
	for (const node of nodes) {
		if (!entries.has(node.hetznerServerId)) {
			entries.set(node.hetznerServerId, {
				from: "node",
				location: node.location,
			});
		}
	}
	const counts = await wakerAssignmentCounts([...entries.keys()]);
	return [...entries.entries()]
		.map(([serverId, entry]) => ({
			assigned: counts.get(serverId) ?? 0,
			location: entry.location,
			max: MAX_IPS_PER_WAKER,
			override: entry.from === "override",
			serverId,
			zone: networkZoneOf(entry.location),
		}))
		.sort(
			(a, b) =>
				a.zone.localeCompare(b.zone) ||
				a.location.localeCompare(b.location) ||
				a.serverId.localeCompare(b.serverId)
		);
}

/** Locations with a live waker (or an operator override). */
export async function wakerLocations(
	config: WakerConfig,
	now = new Date()
): Promise<LocationId[]> {
	if (!config.wakerToken) {
		return [];
	}
	const fresh = await freshNodes(null, now);
	const served = [
		...(Object.keys(
			effectiveWakerOverrides(config.wakerServerIds, fresh)
		) as LocationId[]),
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
