import { z } from "zod";

import { GAME_LIST, GameIdSchema } from "./games";
import { LocationIdSchema } from "./plans";

/**
 * Wake-on-connect (F1). While a game server is hibernated its Floating IPv4
 * is assigned to the shared per-location "waker" VM (Platform stack,
 * `apps/waker`). The waker answers status queries for every assigned IP
 * with a "sleeping" reply and, when a player actually tries to join,
 * asks the control plane to wake the server:
 *
 *   GET  {CONTROL_PLANE_URL}/internal/waker/v1/assignments  -> WakerAssignmentsResponse
 *   POST {CONTROL_PLANE_URL}/internal/waker/v1/wake  WakeRequest -> WakeResponse
 *
 * Both authenticate with `Authorization: Bearer <token>` where the token is
 * the waker's own credential (`wakerNodeToken(master, location, serverId)`
 * from `@alchemy/shared/waker-token`, an HMAC of its identity under the
 * control plane's master WAKER_TOKEN, compared in constant time) and
 * identify the calling VM with the {@link WAKER_HEADERS}. The control plane records each
 * waker (location -> Hetzner server id) from these headers; the
 * provisioner passes that id to hibernating game-server stacks as
 * `GS_WAKER_SERVER_ID`.
 */

export const WAKER_API_PREFIX = "/internal/waker/v1";
export const WAKER_ASSIGNMENTS_PATH = `${WAKER_API_PREFIX}/assignments`;
export const WAKER_WAKE_PATH = `${WAKER_API_PREFIX}/wake`;

export const WAKER_HEADERS = {
	/** Hetzner location of the waker VM, e.g. "fsn1". */
	location: "x-waker-location",
	/** Numeric Hetzner server id of the waker VM (from the metadata service). */
	serverId: "x-waker-server-id",
	/** Waker build version (WAKER_VERSION). */
	version: "x-waker-version",
} as const;

/** How often wakers poll assignments (the response may override it). */
export const WAKER_POLL_INTERVAL_SECONDS = 15;
/** A waker not seen for this long is not used for new hibernations. */
export const WAKER_STALE_AFTER_MS = 5 * 60_000;
/** Per-IP wake debounce on the waker side (one POST per IP per window). */
export const WAKER_WAKE_DEBOUNCE_MS = 30_000;
/** Control-plane rate limit per server for wake requests (token bucket refill). */
export const WAKE_REQUESTS_PER_MINUTE = 6;

/** Texts shown to players by the waker. */
export const WAKER_TEXT = {
	/** Bedrock MOTD line 1 / Source server-name prefix. */
	bedrockMotd: "Sleeping - join to wake",
	/** Minecraft Java login-state Disconnect reason. */
	javaDisconnect: "Server is waking up, retry in ~60s",
	/** Minecraft Java Server List Ping `description.text`. */
	javaMotd: "💤 Sleeping — join to wake",
	/** Minecraft Java Server List Ping `version.name` (protocol is sent as -1 so the client shows it). */
	javaVersionName: "Waking…",
	/** Prefix of the A2S_INFO name: `[Sleeping] <name>`. */
	sourceNamePrefix: "[Sleeping] ",
	/** Source `S2C_CONNREJECT` reason. */
	sourceReject: "Server is waking up, retry in ~60s",
	/**
	 * v4 F10: Minecraft Java Disconnect reason / MOTD and Source reject
	 * reason when the assignment is `disabled` with `disabledReason:
	 * "trial_exhausted"` (mirrors `TRIAL.exhaustedMessage` in plans.ts).
	 */
	trialExhausted: "Free hours used up - upgrade in the panel to wake",
	/** v4: disconnect reason for other `disabled` assignments (auto-wake off, billing). */
	wakeDisabled: "Server is asleep - start it from the panel",
} as const;

/** Why an assignment is `disabled` (v4; absent from older control planes). */
export const WakeDisabledReasonSchema = z.enum([
	"auto_wake_off",
	"billing",
	"suspended",
	"trial_exhausted",
]);
export type WakeDisabledReason = z.infer<typeof WakeDisabledReasonSchema>;

export const WakerPortSchema = z.object({
	port: z.number().int().min(1).max(65_535),
	protocol: z.enum(["tcp", "udp"]),
});
export type WakerPort = z.infer<typeof WakerPortSchema>;

export const WakerAssignmentSchema = z.object({
	/** v4: set when `state` is "disabled"; wakers pick the player-facing text from it. */
	disabledReason: WakeDisabledReasonSchema.optional(),
	gameId: GameIdSchema,
	/** Floating IPv4 currently routed to this waker. */
	ip: z.ipv4(),
	maxPlayers: z.number().int().min(0),
	/** Display name (server name, or the game's server-name variable). */
	name: z.string(),
	/** Public game ports of the game (from the catalog). */
	ports: z.array(WakerPortSchema),
	serverId: z.string(),
	/**
	 * "hibernated": answer as sleeping and wake on join. "waking": a wake is
	 * in progress (keep answering, do not POST again). "disabled": autoWake
	 * off or billing blocked — answer as sleeping but never wake.
	 */
	state: z.enum(["hibernated", "waking", "disabled"]),
});
export type WakerAssignment = z.infer<typeof WakerAssignmentSchema>;

export const WakerAssignmentsResponseSchema = z.object({
	assignments: z.array(WakerAssignmentSchema),
	pollIntervalSeconds: z.number().int().min(5).max(300),
});
export type WakerAssignmentsResponse = z.infer<
	typeof WakerAssignmentsResponseSchema
>;

export const WakeReasonSchema = z.enum([
	/** Minecraft Java: Handshake(next state 2) + Login Start. */
	"minecraft_login",
	/** Source: A2S_GETCHALLENGE ('q') / any non-query datagram (CS2 SteamNetworkingSockets). */
	"source_connect",
	/** Bedrock: RakNet Open Connection Request 1. */
	"raknet_connect",
]);
export type WakeReason = z.infer<typeof WakeReasonSchema>;

export const WakeRequestSchema = z.object({
	gameId: GameIdSchema,
	ip: z.ipv4(),
	reason: WakeReasonSchema,
	/** Player-side address "a.b.c.d:port" for the activity log (optional). */
	remote: z.string().max(64).optional(),
	/** Minecraft username from Login Start when available. */
	username: z.string().max(64).optional(),
});
export type WakeRequest = z.infer<typeof WakeRequestSchema>;

export const WakeResponseSchema = z.object({
	message: z.string().optional(),
	/** v4: why a wake was `rejected` (absent from older control planes). */
	reason: WakeDisabledReasonSchema.optional(),
	retryAfterSeconds: z.number().int().min(0).optional(),
	/**
	 * "queued": a wake job was created. "already_waking": one is pending.
	 * "running": the server is not hibernated (waker assignment is stale).
	 * "rejected": autoWake disabled, billing blocked, suspended or unknown IP.
	 * "rate_limited": try again after `retryAfterSeconds`.
	 */
	status: z.enum([
		"queued",
		"already_waking",
		"running",
		"rejected",
		"rate_limited",
	]),
});
export type WakeResponse = z.infer<typeof WakeResponseSchema>;

/** Environment of the waker service (written to the unit env by the Platform stack). */
export const WakerEnvSchema = z.object({
	/** Base URL of the API server, e.g. https://api.example.com. */
	WAKER_CONTROL_PLANE_URL: z.string().url(),
	/** Network interface the Floating IPs are added to (`ip addr add <ip>/32 dev <if>`). */
	WAKER_INTERFACE: z.string().default("eth0"),
	WAKER_LOCATION: LocationIdSchema,
	WAKER_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
	/**
	 * This waker's derived credential (`wakerNodeToken` of its location and
	 * Hetzner id under the API server's master WAKER_TOKEN).
	 */
	WAKER_TOKEN: z.string().min(32),
});
export type WakerEnv = z.infer<typeof WakerEnvSchema>;

/**
 * Every public game port of the catalog (deduplicated). The waker listens
 * on all of them, and the waker VM's firewall opens exactly these.
 */
export function wakerListenPorts(): WakerPort[] {
	const seen = new Set<string>();
	const ports: WakerPort[] = [];
	for (const game of GAME_LIST) {
		for (const port of game.ports) {
			const key = `${port.protocol}/${port.port}`;
			if (port.public && !seen.has(key)) {
				seen.add(key);
				ports.push({ port: port.port, protocol: port.protocol });
			}
		}
	}
	return ports.sort((a, b) =>
		a.port === b.port ? a.protocol.localeCompare(b.protocol) : a.port - b.port
	);
}

/**
 * v7 L3b: response header the control plane sets ("1") when a waker
 * authenticated with a token derived from `WAKER_TOKEN_PREVIOUS` instead of
 * the current `WAKER_TOKEN`. The waker logs a warning once per process;
 * operators watch `alchemy_waker_auth_previous_total` drop to 0 before
 * unsetting the previous token.
 */
export const WAKER_TOKEN_STALE_HEADER = "x-waker-token-stale";
/** Env name of the previous master token accepted during a rotation (control plane only). */
export const WAKER_TOKEN_PREVIOUS_ENV = "WAKER_TOKEN_PREVIOUS";
