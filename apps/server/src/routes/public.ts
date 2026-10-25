import { connectAddress } from "@alchemy/db/dto";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import { SubdomainSchema } from "@alchemy/shared/domains";
import {
	BADGE_CONTENT_TYPE,
	BadgeQuerySchema,
	badgeText,
	escapeXml,
	PUBLIC_STATUS_CACHE_SECONDS,
	PUBLIC_STATUS_REQUESTS_PER_MINUTE,
	PUBLIC_WAKE_REQUESTS_PER_HOUR,
	type PublicServerState,
	type PublicServerStatusDto,
	PublicWakeInputSchema,
	type PublicWakeResponse,
} from "@alchemy/shared/public-status";
import { TURNSTILE_ACTIONS } from "@alchemy/shared/turnstile";
import { type Context, Hono } from "hono";

import { clientIp, rateLimitKey } from "../lib/client-ip";
import { ApiHttpError, notFound, tooManyRequests } from "../lib/errors";
import { LruCache } from "../lib/lru-cache";
import { TokenBucketLimiter } from "../lib/rate-limit";
import { readJson, readQuery } from "../lib/validate";
import { effectiveVariables } from "../services/mods";
import { queueWake } from "../services/power";
import type { AppDeps } from "../types";
import { wakeDisabledReason } from "./waker";

const CACHE_CONTROL = "public, max-age=15, stale-while-revalidate=15";
const CACHE_ENTRIES = 5000;
const NAME_SAMPLE = 12;
const HOUR_SECONDS = 3600;
const MOTD_KEYS = ["MOTD", "SERVER_NAME", "SRCDS_HOSTNAME", "CS2_SERVERNAME"];
const VERSION_EXACT = /^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/;
const BADGE_CHAR_WIDTH = 6.5;
const BADGE_PADDING = 10;
const BADGE_HEIGHT = 20;

const notPublic = () => notFound("No public server with this name");

/** Public state of a server (online, starting, sleeping, waking, offline). */
export function publicState(server: GameServerDoc): PublicServerState {
	switch (server.status) {
		case "active":
			if (server.powerState === "running") {
				return "online";
			}
			return server.powerState === "starting" ||
				server.powerState === "installing"
				? "starting"
				: "offline";
		case "installing":
		case "provisioning":
		case "queued":
			return "starting";
		case "waking":
			return "waking";
		case "hibernated":
		case "hibernating":
		case "suspended":
			return "sleeping";
		default:
			return "offline";
	}
}

/** Width-estimated, monochrome two-part badge (no external fonts or links). */
export function renderBadge(
	label: string,
	value: string,
	style: "flat" | "plastic"
): string {
	const left = Math.round(label.length * BADGE_CHAR_WIDTH + BADGE_PADDING * 2);
	const right = Math.round(value.length * BADGE_CHAR_WIDTH + BADGE_PADDING * 2);
	const width = left + right;
	const radius = style === "plastic" ? 4 : 3;
	const gloss =
		style === "plastic"
			? `<linearGradient id="g" x2="0" y2="100%"><stop offset="0" stop-color="#fff" stop-opacity=".12"/><stop offset="1" stop-opacity=".12"/></linearGradient><rect width="${width}" height="${BADGE_HEIGHT}" rx="${radius}" fill="url(#g)"/>`
			: "";
	const safeLabel = escapeXml(label);
	const safeValue = escapeXml(value);
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${BADGE_HEIGHT}" role="img" aria-label="${safeLabel}: ${safeValue}"><title>${safeLabel}: ${safeValue}</title><clipPath id="r"><rect width="${width}" height="${BADGE_HEIGHT}" rx="${radius}"/></clipPath><g clip-path="url(#r)"><rect width="${left}" height="${BADGE_HEIGHT}" fill="#000"/><rect x="${left}" width="${right}" height="${BADGE_HEIGHT}" fill="#fff"/></g>${gloss}<rect x=".5" y=".5" width="${width - 1}" height="${BADGE_HEIGHT - 1}" rx="${radius}" fill="none" stroke="#333"/><g font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle"><text x="${left / 2}" y="14" fill="#fff">${safeLabel}</text><text x="${left + right / 2}" y="14" fill="#000">${safeValue}</text></g></svg>`;
}

/**
 * Public status page API (v4 F12): `/api/public/servers/:label` (+ badge,
 * "Wake now"). Off by default per server; unknown labels and private
 * servers answer the same 404. Responses are cached for
 * PUBLIC_STATUS_CACHE_SECONDS and rate limited per client IP.
 */
export function createPublicRoutes(deps: AppDeps) {
	const { billing, bus, config, turnstile } = deps;
	const app = new Hono();
	const cache = new LruCache<PublicServerStatusDto>(CACHE_ENTRIES);
	bus.onPublicStatusChange((labels) => {
		for (const label of labels) {
			cache.delete(label);
		}
	});
	const reads = new TokenBucketLimiter({
		capacity: PUBLIC_STATUS_REQUESTS_PER_MINUTE,
		refillPerSecond: PUBLIC_STATUS_REQUESTS_PER_MINUTE / 60,
	});
	const wakes = new TokenBucketLimiter({
		capacity: PUBLIC_WAKE_REQUESTS_PER_HOUR,
		refillPerSecond: PUBLIC_WAKE_REQUESTS_PER_HOUR / HOUR_SECONDS,
	});

	const limit = (c: Context, limiter: TokenBucketLimiter) => {
		const ip = clientIp(c) || "unknown";
		const wait = limiter.take(rateLimitKey(ip));
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		return ip;
	};

	const labelOf = (c: Context): string => {
		const parsed = SubdomainSchema.safeParse(c.req.param("label") ?? "");
		if (!parsed.success) {
			throw notPublic();
		}
		return parsed.data;
	};

	const findPublic = async (label: string): Promise<GameServerDoc> => {
		const server = await GameServer.findOne({
			"publicStatus.enabled": true,
			status: { $nin: ["deleted", "deleting"] },
			subdomain: label,
		}).exec();
		if (!server) {
			throw notPublic();
		}
		return server;
	};

	const toStatus = (server: GameServerDoc): PublicServerStatusDto => {
		const variables = effectiveVariables(server);
		const state = publicState(server);
		const snapshot = bus.getPlayers(server._id.toString());
		const stats = bus.getStats(server._id.toString());
		let players: PublicServerStatusDto["players"] = null;
		if (state === "online" && snapshot?.supported) {
			players = {
				max: Math.max(0, snapshot.max),
				online: Math.max(0, snapshot.online),
				sample: server.publicStatus?.showPlayerNames
					? snapshot.players.slice(0, NAME_SAMPLE).map((player) => player.name)
					: [],
			};
		} else if (state === "online" && stats?.players) {
			players = {
				max: Math.max(0, stats.players.max),
				online: Math.max(0, stats.players.online),
				sample: [],
			};
		}
		const configured = (variables.VERSION ?? "").trim();
		const version =
			server.lastRunVersion ??
			(VERSION_EXACT.test(configured) ? configured : null);
		const motd = MOTD_KEYS.map((key) => variables[key]).find(
			(value) => value && value.trim() !== ""
		);
		const wakeable =
			server.status === "hibernated" &&
			Boolean(server.autoWake?.enabled) &&
			Boolean(server.publicStatus?.publicWake) &&
			wakeDisabledReason(server, billing) === null;
		return {
			connectAddress: connectAddress(server, { dnsZone: config.dnsZone }),
			gameId: server.gameId,
			label: server.subdomain ?? "",
			motd: motd ?? null,
			name: server.name,
			players,
			state,
			updatedAt: new Date().toISOString(),
			version,
			wake: { available: wakeable, requiresTurnstile: turnstile.enabled },
		};
	};

	const statusFor = async (label: string): Promise<PublicServerStatusDto> => {
		const cached = cache.get(label);
		if (cached) {
			return cached;
		}
		const status = toStatus(await findPublic(label));
		cache.set(label, status, PUBLIC_STATUS_CACHE_SECONDS * 1000);
		return status;
	};

	app.get("/api/public/servers/:label", async (c) => {
		limit(c, reads);
		const status = await statusFor(labelOf(c));
		c.header("Cache-Control", CACHE_CONTROL);
		return c.json(status);
	});

	app.get("/api/public/servers/:label/badge.svg", async (c) => {
		limit(c, reads);
		const { style } = readQuery(c, BadgeQuerySchema);
		const status = await statusFor(labelOf(c));
		c.header("Cache-Control", CACHE_CONTROL);
		c.header("Content-Type", BADGE_CONTENT_TYPE);
		c.header("X-Content-Type-Options", "nosniff");
		return c.body(renderBadge(status.label, badgeText(status), style));
	});

	app.post("/api/public/servers/:label/wake", async (c) => {
		const ip = limit(c, wakes);
		const label = labelOf(c);
		const input = await readJson(c, PublicWakeInputSchema);
		await turnstile.assert(
			input.turnstileToken,
			TURNSTILE_ACTIONS.publicWake,
			ip
		);
		const server = await findPublic(label);
		const respond = (body: PublicWakeResponse) => {
			cache.delete(label);
			return c.json(body);
		};
		if (
			server.status === "waking" ||
			(await deps.queue.hasPendingJob(server._id.toString(), ["wake"]))
		) {
			return respond({
				message: "The server is already waking up",
				status: "already_waking",
			});
		}
		if (server.status !== "hibernated") {
			return c.json({
				message: "The server is not asleep",
				status: "running",
			} satisfies PublicWakeResponse);
		}
		const status = toStatus(server);
		if (!status.wake.available) {
			return c.json({
				message: "This server cannot be woken from its status page",
				status: "rejected",
			} satisfies PublicWakeResponse);
		}
		const wait = deps.limits.wake.take(server._id.toString());
		if (wait > 0) {
			return c.json({
				message: `Try again in ${wait}s`,
				status: "rate_limited",
			} satisfies PublicWakeResponse);
		}
		try {
			await queueWake(deps, server, null, {
				message: "Woken from the public status page",
				metadata: { remote: ip },
				source: "public",
				type: "server.public_wake",
			});
		} catch (error) {
			const message =
				error instanceof ApiHttpError
					? error.message
					: "The server cannot be woken now";
			return c.json({
				message,
				status: "rejected",
			} satisfies PublicWakeResponse);
		}
		return respond({
			message: "Waking up: this takes about a minute",
			status: "queued",
		});
	});

	return app;
}
