import { timingSafeEqual } from "node:crypto";

import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import {
	WakerNode,
	type WakerNodeFields,
} from "@alchemy/db/models/waker-node.model";
import type { ServerStatus } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import {
	type LocationId,
	LocationIdSchema,
	networkZoneOf,
} from "@alchemy/shared/plans";
import {
	WAKER_API_PREFIX,
	WAKER_HEADERS,
	WAKER_POLL_INTERVAL_SECONDS,
	WAKER_STALE_AFTER_MS,
	WAKER_TOKEN_STALE_HEADER,
	type WakeDisabledReason,
	type WakeRequest,
	WakeRequestSchema,
	type WakeResponse,
	type WakerAssignment,
} from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import { Hono } from "hono";
import { z } from "zod";
import type { BillingService } from "../billing/service";
import { clientIp, rateLimitKey } from "../lib/client-ip";
import { errorBody, toApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { countWakerAuthPrevious } from "../observability/counters";
import { logActivity } from "../services/activity";
import { effectiveVariables } from "../services/mods";
import { queueWake } from "../services/power";
import { isTrialExhausted } from "../services/trial";
import {
	MAX_IPS_PER_WAKER,
	wakerAssignmentCounts,
	wakerCandidates,
	zoneLocations,
} from "../services/wakers";
import type { AppDeps } from "../types";

const log = createLogger("routes.waker");

const BEARER = /^Bearer\s+(.+)$/i;
const DEFAULT_MAX_PLAYERS = 20;
const MAX_PLAYER_KEYS = ["MAX_PLAYERS", "CS2_MAXPLAYERS", "SRCDS_MAXPLAYERS"];
/** Statuses whose Floating IP may be routed to a waker. */
const ASSIGNED_STATUSES: ServerStatus[] = [
	"hibernated",
	"waking",
	"hibernating",
	"suspended",
];
const WAKE_JOBS = ["wake", "deploy", "redeploy"] as const;

const WAKE_REJECT_MESSAGES: Record<WakeDisabledReason, string> = {
	auto_wake_off: "Auto-wake is disabled",
	billing: "Billing does not allow waking",
	suspended: "The server is suspended",
	trial_exhausted: "Free trial hours are used up",
};

/** A real Hetzner server id: positive, no leading zero ("0" means unknown). */
export const HETZNER_SERVER_ID = /^[1-9]\d{0,11}$/;

export const WakerHeadersSchema = z.object({
	location: LocationIdSchema,
	serverId: z.string().regex(HETZNER_SERVER_ID),
	version: z.string().trim().max(64).default(""),
});
type WakerIdentity = z.infer<typeof WakerHeadersSchema>;

interface WakerEnv {
	Variables: { waker: WakerIdentity };
}

/** Constant-time comparison of the presented bearer token. */
export function wakerTokenMatches(
	presented: string | undefined,
	expected: string
): boolean {
	if (!presented) {
		return false;
	}
	const a = Buffer.from(presented, "utf8");
	const b = Buffer.from(expected, "utf8");
	// Compare equal-length buffers even on a length mismatch (no early exit).
	const same = a.length === b.length;
	return timingSafeEqual(same ? a : b, b) && same;
}

/**
 * v7 L3b: which master token the presented credential derives from:
 * `current` (WAKER_TOKEN), `previous` (WAKER_TOKEN_PREVIOUS during a
 * rotation) or null. Both comparisons always run (timing-safe).
 */
export function wakerTokenMatch(
	presented: string | undefined,
	current: string,
	previous: string | null,
	location: string,
	serverId: string
): "current" | "previous" | null {
	const isCurrent = wakerTokenMatches(
		presented,
		wakerNodeToken(current, location, serverId)
	);
	const isPrevious =
		previous !== null &&
		wakerTokenMatches(presented, wakerNodeToken(previous, location, serverId));
	if (isCurrent) {
		return "current";
	}
	return isPrevious ? "previous" : null;
}

/**
 * v7 L3b: a waker still on WAKER_TOKEN_PREVIOUS gets the stale header and
 * is counted (`alchemy_waker_auth_previous_total`); never an auth failure.
 */
export function flagPreviousToken(
	match: "current" | "previous" | null,
	location: string,
	setHeader: (name: string, value: string) => void
): void {
	if (match !== "previous") {
		return;
	}
	setHeader(WAKER_TOKEN_STALE_HEADER, "1");
	countWakerAuthPrevious(location);
}

/** Max players shown by the waker: the server's variables, else the catalog default. */
export function maxPlayersFor(server: GameServerDoc): number {
	const variables = effectiveVariables(server);
	for (const key of MAX_PLAYER_KEYS) {
		const value = Number(variables[key]);
		if (Number.isInteger(value) && value >= 0) {
			return value;
		}
	}
	return DEFAULT_MAX_PLAYERS;
}

/** Why a hibernated server must not be woken by a join (v4), or null. */
export function wakeDisabledReason(
	server: GameServerDoc,
	billing: Pick<BillingService, "canRun">
): WakeDisabledReason | null {
	if (server.status === "suspended" || server.suspendedAt) {
		return "suspended";
	}
	if (isTrialExhausted(server)) {
		return "trial_exhausted";
	}
	if (!server.autoWake?.enabled) {
		return "auto_wake_off";
	}
	if (!billing.canRun(server)) {
		return "billing";
	}
	return null;
}

/** Waker state of an assigned server. */
export function assignmentState(
	server: GameServerDoc,
	billing: Pick<BillingService, "canRun">
): WakerAssignment["state"] {
	if (server.status === "waking" || server.status === "hibernating") {
		return "waking";
	}
	return wakeDisabledReason(server, billing) ? "disabled" : "hibernated";
}

export function toAssignment(
	server: GameServerDoc,
	billing: Pick<BillingService, "canRun">
): WakerAssignment | null {
	const game = GAMES[server.gameId];
	if (!(game && server.ipv4)) {
		return null;
	}
	const state = assignmentState(server, billing);
	const disabledReason =
		state === "disabled" ? wakeDisabledReason(server, billing) : null;
	return {
		...(disabledReason ? { disabledReason } : {}),
		gameId: server.gameId,
		ip: server.ipv4,
		maxPlayers: maxPlayersFor(server),
		name: server.name,
		ports: game.ports
			.filter((port) => port.public)
			.map((port) => ({ port: port.port, protocol: port.protocol })),
		serverId: server._id.toString(),
		state,
	};
}

/**
 * Decide and queue a wake for a player's join attempt (F1). Idempotent:
 * a pending wake/deploy job (or a wake being queued right now) answers
 * `already_waking` without enqueuing.
 */
export async function handleWakeRequest(
	deps: Pick<AppDeps, "billing" | "limits" | "queue" | "store">,
	location: LocationId,
	wakerServerId: string,
	request: WakeRequest,
	inflight: Set<string> = new Set()
): Promise<WakeResponse> {
	const byAddress = {
		deletedAt: null,
		ipv4: request.ip,
		// v5 H5: a waker serves every location of its network zone.
		location: { $in: zoneLocations(location) },
		status: { $ne: "deleted" as const },
	};
	// The server routed to this waker wins when an address is shared (the
	// local driver's loopback; a Floating IP mid-reassignment), else any
	// server on the address answers with its status.
	const server =
		(await GameServer.findOne({ ...byAddress, wakerServerId }).exec()) ??
		(await GameServer.findOne(byAddress).exec());
	if (!server) {
		return { message: "Unknown address", status: "rejected" };
	}
	const serverId = server._id.toString();
	if (
		inflight.has(serverId) ||
		server.status === "waking" ||
		(await deps.queue.hasPendingJob(serverId, [...WAKE_JOBS]))
	) {
		return { status: "already_waking" };
	}
	if (server.status !== "hibernated") {
		return server.status === "hibernating"
			? { status: "already_waking" }
			: { status: "running" };
	}
	// Only the waker the Floating IP is routed to may wake (the same scoping
	// as /assignments); others learn nothing beyond the status above.
	if (server.wakerServerId !== wakerServerId) {
		return {
			message: "Address is not routed to this waker",
			status: "rejected",
		};
	}
	if (server.desiredState === "deleted") {
		return { message: "Server is being deleted", status: "rejected" };
	}
	const disabled = wakeDisabledReason(server, deps.billing);
	if (disabled) {
		return {
			message: WAKE_REJECT_MESSAGES[disabled],
			reason: disabled,
			status: "rejected",
		};
	}
	const retryAfterSeconds = deps.limits.wake.take(serverId);
	if (retryAfterSeconds > 0) {
		return { retryAfterSeconds, status: "rate_limited" };
	}
	inflight.add(serverId);
	try {
		const who = request.username ?? "a player";
		await queueWake(deps, server, null, {
			message: `Woken by ${who} connecting (${request.reason})`,
			metadata: {
				reason: request.reason,
				remote: request.remote ?? null,
				username: request.username ?? null,
			},
			source: "waker",
			type: "server.autowake",
		});
		return { status: "queued" };
	} catch (error) {
		return {
			message: toApiHttpError(error).message,
			status: "rejected",
		};
	} finally {
		inflight.delete(serverId);
	}
}

/**
 * A zone's waker was replaced (new Hetzner id), went away, or the wakers
 * moved projects (v5: CustomerBase declares them in the customer project,
 * so every old Platform waker id is gone): Hetzner unassigned the old
 * VM's Floating IPs, so re-run hibernate for every auto-wake server of the
 * network zone (v5 H5) pinned to a waker that is not live (or to none,
 * e.g. hibernated while every waker was full). Servers pinned to a live
 * waker of the zone (a fresh node, or an effective `WAKER_SERVER_IDS`
 * entry) are left alone. At most as many servers are queued as the live
 * wakers have free slots ({@link MAX_IPS_PER_WAKER}), so a full zone does
 * not churn hibernate jobs; old-id pins go first. The alchemy driver
 * picks the least-loaded waker and re-assigns the IP; the worker then
 * stores the new `wakerServerId`. `queueHibernate` would no-op (already
 * hibernated), hence the direct enqueue. `running` keeps concurrent
 * waker calls from starting two passes per zone.
 */
export async function reassignHibernatedServers(
	deps: Pick<AppDeps, "config" | "queue">,
	location: LocationId,
	wakerServerId: string,
	running: Set<string> = new Set(),
	now = new Date()
): Promise<number> {
	const zone = zoneLocations(location);
	const key = networkZoneOf(location);
	if (running.has(key)) {
		return 0;
	}
	running.add(key);
	try {
		const candidates = await wakerCandidates(deps.config, location, now);
		const keep = [
			...new Set([
				wakerServerId,
				...candidates.map((candidate) => candidate.serverId),
			]),
		];
		const counts = await wakerAssignmentCounts(keep);
		let free = 0;
		for (const count of counts.values()) {
			free += Math.max(0, MAX_IPS_PER_WAKER - count);
		}
		if (free === 0) {
			return 0;
		}
		const servers = await GameServer.find({
			"autoWake.enabled": true,
			deletedAt: null,
			desiredState: "hibernated",
			location: { $in: zone },
			status: "hibernated",
			wakerServerId: { $nin: keep },
		})
			.select({ _id: 1, wakerServerId: 1 })
			.sort({ updatedAt: 1 })
			.lean<{ _id: unknown; wakerServerId?: string | null }[]>()
			.exec();
		// Servers pinned to an old waker id lost their routing just now.
		servers.sort((a, b) => Number(!a.wakerServerId) - Number(!b.wakerServerId));
		let queued = 0;
		for (const server of servers) {
			if (queued >= free) {
				break;
			}
			const serverId = String(server._id);
			if (await deps.queue.hasPendingJob(serverId)) {
				continue;
			}
			await deps.queue.enqueue(serverId, "hibernate", {
				context: { reason: "waker_replaced", wakerServerId },
			});
			await logActivity({
				message: "Re-pointing Floating IP to replaced waker",
				metadata: {
					location,
					previousWakerServerId: server.wakerServerId ?? null,
					wakerServerId,
				},
				serverId,
				type: "server.hibernate",
				userId: null,
			});
			queued += 1;
		}
		if (queued > 0) {
			log.info("re-pointing floating ips to replaced waker", {
				location,
				queued,
				wakerServerId,
			});
		}
		return queued;
	} finally {
		running.delete(key);
	}
}

/** A zone is re-checked for stranded servers at most this often per heartbeat. */
export const WAKER_REASSIGN_INTERVAL_MS = 10 * 60_000;

/**
 * Whether a waker call should run `reassignHibernatedServers`: a new,
 * replaced or returning (stale) waker re-points the zone's stranded
 * servers at once; otherwise a pass runs every few minutes, which also
 * covers servers left by a waker that was deleted (v5 H5).
 */
export function reassignmentDue(
	previous: Pick<WakerNodeFields, "hetznerServerId" | "lastSeenAt"> | null,
	serverId: string,
	lastPassAt: number,
	now = Date.now()
): boolean {
	const changed =
		previous === null ||
		previous.hetznerServerId !== serverId ||
		now - new Date(previous.lastSeenAt).getTime() > WAKER_STALE_AFTER_MS;
	return changed || now - lastPassAt >= WAKER_REASSIGN_INTERVAL_MS;
}

/** One log line per (location, ignored id, registered id). */
const warnedConflicts = new Set<string>();

/**
 * Upsert the location's `WakerNode` from an authenticated call, unless
 * another waker of the location is registered and fresh (v5 migration:
 * the old Platform waker and the new CustomerBase one both run until the
 * Platform stack is redeployed). The registered one keeps the node until
 * it goes stale, so the node does not flip between the two ids on every
 * heartbeat and each flip does not start a reassignment pass. The other
 * waker is still served (its own assignments), just not registered.
 */
export async function registerWakerNode(
	location: LocationId,
	serverId: string,
	remoteIp: string,
	version: string,
	now = new Date()
): Promise<{
	conflict: boolean;
	previous: WakerNodeFields | null;
}> {
	const $set = {
		hetznerServerId: serverId,
		lastSeenAt: now,
		remoteIp: remoteIp.slice(0, 64),
		version,
	};
	const staleBefore = new Date(now.getTime() - WAKER_STALE_AFTER_MS);
	const previous = await WakerNode.findOneAndUpdate(
		{
			$or: [
				{ hetznerServerId: serverId },
				{ lastSeenAt: { $lte: staleBefore } },
			],
			location,
		},
		{ $set },
		{ returnDocument: "before" }
	)
		.lean<WakerNodeFields>()
		.exec();
	if (previous) {
		return { conflict: false, previous };
	}
	const existing = await WakerNode.findOne({ location })
		.lean<WakerNodeFields>()
		.exec();
	if (existing) {
		const key = `${location}:${serverId}:${existing.hetznerServerId}`;
		if (!warnedConflicts.has(key)) {
			warnedConflicts.add(key);
			log.warn(
				"another fresh waker is registered for this location; not replacing it until it goes stale",
				{ location, registered: existing.hetznerServerId, serverId }
			);
		}
		return { conflict: true, previous: existing };
	}
	await WakerNode.updateOne({ location }, { $set }, { upsert: true }).exec();
	return { conflict: false, previous: null };
}

/**
 * `/internal/waker/v1/*`, authenticated with the waker's own credential
 * ({@link wakerNodeToken} of its location + Hetzner id under WAKER_TOKEN;
 * no session). The identity headers are only trusted because the token is
 * bound to them.
 */
export function createWakerRoutes(deps: AppDeps) {
	const { billing, config } = deps;
	const app = new Hono<WakerEnv>();
	const inflight = new Set<string>();
	const reassigning = new Set<string>();
	/** Last periodic reassignment pass per network zone. */
	const lastPass = new Map<string, number>();

	app.use(`${WAKER_API_PREFIX}/*`, async (c, next) => {
		if (!config.wakerToken) {
			return c.json(
				errorBody("waker_disabled", "Wake-on-connect is not configured"),
				503
			);
		}
		const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
		const identity = WakerHeadersSchema.safeParse({
			location: c.req.header(WAKER_HEADERS.location),
			serverId: c.req.header(WAKER_HEADERS.serverId),
			version: c.req.header(WAKER_HEADERS.version) ?? "",
		});
		if (!identity.success) {
			// Without a valid identity the bound token cannot be checked; a
			// missing / "0" server id never reaches the WakerNode registry.
			return c.json(
				errorBody("bad_request", "Missing or invalid waker headers"),
				400
			);
		}
		const ip = clientIp(c);
		const blocked = ip ? deps.limits.authFailures.peek(rateLimitKey(ip)) : 0;
		if (blocked > 0) {
			c.header("Retry-After", String(blocked));
			return c.json(
				errorBody(
					"rate_limited",
					`Too many failed attempts, retry in ${blocked}s`
				),
				429
			);
		}
		const { location, serverId } = identity.data;
		const match = wakerTokenMatch(
			token,
			config.wakerToken,
			config.wakerTokenPrevious,
			location,
			serverId
		);
		flagPreviousToken(match, location, (name, value) => c.header(name, value));
		if (match === null) {
			// v3 H10: failed authentications are limited per client IP.
			if (ip) {
				deps.limits.authFailures.take(rateLimitKey(ip));
			}
			return c.json(errorBody("unauthorized", "Invalid waker token"), 401);
		}
		c.set("waker", identity.data);
		const registered = await registerWakerNode(
			location,
			serverId,
			ip,
			identity.data.version
		).catch((error: unknown) => {
			log.warn("waker node upsert failed", { error: errorMessage(error) });
			return { conflict: false, previous: null };
		});
		const zoneKey = networkZoneOf(location);
		// v5: also with a WAKER_SERVER_IDS entry for the location; a stale
		// one (another id registered in the zone) is ignored by the lookup.
		// A waker that lost the registry to a fresh one (migration overlap)
		// starts no pass: its view of the zone is not the registered one.
		if (
			!registered.conflict &&
			reassignmentDue(registered.previous, serverId, lastPass.get(zoneKey) ?? 0)
		) {
			lastPass.set(zoneKey, Date.now());
			reassignHibernatedServers(deps, location, serverId, reassigning).catch(
				(error: unknown) =>
					log.warn("waker reassignment failed", {
						error: errorMessage(error),
						location,
					})
			);
		}
		await next();
	});

	app.get(`${WAKER_API_PREFIX}/assignments`, async (c) => {
		const waker = c.get("waker");
		const servers = await GameServer.find({
			deletedAt: null,
			ipv4: { $ne: null },
			location: { $in: zoneLocations(waker.location) },
			status: { $in: ASSIGNED_STATUSES },
			wakerServerId: waker.serverId,
		}).exec();
		const assignments = servers
			.map((server) => toAssignment(server, billing))
			.filter((a): a is WakerAssignment => a !== null);
		return c.json({
			assignments,
			pollIntervalSeconds: WAKER_POLL_INTERVAL_SECONDS,
		});
	});

	app.post(`${WAKER_API_PREFIX}/wake`, async (c) => {
		const waker = c.get("waker");
		let body: unknown;
		try {
			body = await c.req.json();
		} catch {
			return c.json(errorBody("bad_request", "Body must be JSON"), 400);
		}
		const parsed = WakeRequestSchema.safeParse(body);
		if (!parsed.success) {
			return c.json(errorBody("bad_request", "Invalid wake request"), 400);
		}
		const response = await handleWakeRequest(
			deps,
			waker.location,
			waker.serverId,
			parsed.data,
			inflight
		);
		if (response.status === "queued") {
			log.info("wake queued by waker", {
				ip: parsed.data.ip,
				location: waker.location,
				reason: parsed.data.reason,
			});
		}
		return c.json(response);
	});

	return app;
}
