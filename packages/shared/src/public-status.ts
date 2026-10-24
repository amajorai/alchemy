import { z } from "zod";

import { GameIdSchema } from "./games";
import { TurnstileTokenSchema } from "./turnstile";

/**
 * Public status page, badge and query API (v4 F12). Off by default: the
 * owner (or a member with `settings`) enables `publicStatus` per server,
 * which requires a vanity subdomain (`label`, see `@alchemy/shared/domains`)
 * because the label is the public identifier (server ids and slugs stay
 * private).
 *
 *   GET  /api/public/servers/:label            -> PublicServerStatusDto (no auth)
 *   GET  /api/public/servers/:label/badge.svg  -> image/svg+xml         (no auth)
 *   POST /api/public/servers/:label/wake  PublicWakeInput -> PublicWakeResponse (no auth)
 *   web: /s/[label]                           (status page, monochrome)
 *
 * Responses are served from an in-memory cache ({@link PUBLIC_STATUS_CACHE_SECONDS})
 * with `Cache-Control: public, max-age=15, stale-while-revalidate=15`, rate
 * limited per client IP ({@link PUBLIC_STATUS_REQUESTS_PER_MINUTE}; 429 with
 * `Retry-After`). Unknown labels and servers without `publicStatus` answer
 * the same 404 so labels cannot be enumerated. Nothing private is exposed:
 * no ids, owner, IP when hidden behind a hostname, or plan details.
 *
 * "Wake now" is available when the server is hibernated with auto-wake
 * and the owner enabled `publicWake`. With Turnstile configured the request
 * must carry a valid token (`turnstileToken`); without it the endpoint
 * relies on its limits alone: {@link PUBLIC_WAKE_REQUESTS_PER_HOUR} per IP
 * plus the waker's per-server wake rate limit, and the usual wake gate
 * (billing, trial hours, suspension).
 */

export const PUBLIC_STATUS_CACHE_SECONDS = 20;
export const PUBLIC_STATUS_REQUESTS_PER_MINUTE = 60;
export const PUBLIC_WAKE_REQUESTS_PER_HOUR = 10;
/** Web route prefix of the status page. */
export const PUBLIC_STATUS_WEB_PATH = "/s";
export const BADGE_CONTENT_TYPE = "image/svg+xml";

export const PublicServerStateSchema = z.enum([
	"online",
	"starting",
	"sleeping",
	"waking",
	"offline",
]);
export type PublicServerState = z.infer<typeof PublicServerStateSchema>;

export const PublicServerStatusDtoSchema = z.object({
	/** Address players connect with (hostname preferred over IP); null while offline without DNS. */
	connectAddress: z.string().nullable(),
	gameId: GameIdSchema,
	label: z.string(),
	/** Minecraft MOTD / server name when known, else the server name. */
	motd: z.string().nullable(),
	name: z.string(),
	players: z
		.object({
			max: z.number().int().min(0),
			online: z.number().int().min(0),
			/** Names only when the game reports them and the owner allows it (`showPlayerNames`). */
			sample: z.array(z.string()).max(12),
		})
		.nullable(),
	state: PublicServerStateSchema,
	/** ISO time the data was computed (cache). */
	updatedAt: z.string(),
	/** Game version when known (Minecraft `VERSION` resolved, e.g. "26.3"). */
	version: z.string().nullable(),
	wake: z.object({
		/** "Wake now" may be offered. */
		available: z.boolean(),
		/** A Turnstile token is required (site key in CatalogFeatures). */
		requiresTurnstile: z.boolean(),
	}),
});
export type PublicServerStatusDto = z.infer<typeof PublicServerStatusDtoSchema>;

export const PublicWakeInputSchema = z.object({
	turnstileToken: TurnstileTokenSchema.optional(),
});
export type PublicWakeInput = z.infer<typeof PublicWakeInputSchema>;

export const PublicWakeResponseSchema = z.object({
	message: z.string(),
	status: z.enum([
		"queued",
		"already_waking",
		"running",
		"rejected",
		"rate_limited",
	]),
});
export type PublicWakeResponse = z.infer<typeof PublicWakeResponseSchema>;

/** Server settings behind the public page (`GameServerDto.publicStatus`, `PATCH { publicStatus }` [settings]). */
export const PublicStatusSettingsSchema = z.object({
	enabled: z.boolean(),
	/** Offer "Wake now" on the page. */
	publicWake: z.boolean().default(false),
	/** Include online player names (Minecraft sample) on the page. */
	showPlayerNames: z.boolean().default(false),
});
export type PublicStatusSettings = z.infer<typeof PublicStatusSettingsSchema>;

/** Badge query: `?style=flat|plastic` (both monochrome). */
export const BadgeQuerySchema = z.object({
	style: z.enum(["flat", "plastic"]).default("flat"),
});

const XML_ESCAPES: Record<string, string> = {
	"'": "&apos;",
	'"': "&quot;",
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
};
const XML_SPECIAL = /["&'<>]/g;

/** Escape text for SVG/XML content and attributes. */
export function escapeXml(text: string): string {
	return text.replace(XML_SPECIAL, (char) => XML_ESCAPES[char] ?? char);
}

/** Badge right-hand text for a status ("12/20 online", "sleeping", "offline"). */
export function badgeText(
	status: Pick<PublicServerStatusDto, "players" | "state">
): string {
	if (status.state === "online" && status.players) {
		return `${status.players.online}/${status.players.max} online`;
	}
	return status.state;
}
