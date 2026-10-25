import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import {
	CLIENT_CAPABILITIES_QUERY,
	type ClientCapability,
	ClientSocketMessageSchema,
	dtoForClient,
	type GameServerDto,
	type ServerSocketMessage,
} from "@alchemy/shared/api";
import {
	type ApiKeyScope,
	apiKeyAccess,
	WS_TICKET_QUERY_PARAM,
} from "@alchemy/shared/api-keys";
import { hasPermission, type ServerAccess } from "@alchemy/shared/permissions";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import type { WSContext } from "hono/ws";
import type { AppConfig } from "../config";
import { runAsActor } from "../lib/actor-context";
import {
	ALL_CLIENT_CAPABILITIES,
	clientCapabilitiesFrom,
} from "../lib/client-capabilities";
import { errorBody, toApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import {
	loadScopedServerAccess,
	missingPermissionMessage,
} from "../services/access";
import { sessionActive } from "../services/account-security";
import { performPower } from "../services/power";
import {
	authenticateApiKey,
	getSessionIdentity,
	presentedApiKey,
} from "../services/session";
import { findSessionUser } from "../services/users";
import { redeemWsTicket } from "../services/ws-tickets";
import type { AppDeps, SessionUser } from "../types";

const log = createLogger("routes.socket");

const CONSOLE_INIT_LINES = 500;
/** How often a socket opened with an API key re-checks the key (v4 F3). */
export const KEY_RECHECK_MS = 60_000;
const MAX_CLIENT_FRAME = 16 * 1024;
/** Close code when the user's access to the server was removed (F5). */
export const CLOSE_ACCESS_REMOVED = 4403;

interface SocketContext {
	access: ServerAccess;
	/** v5: what the client parses (`?caps=`); none for pre-v5 clients. */
	capabilities: ReadonlySet<ClientCapability>;
	/** v4 F3: the API key behind the socket (ticket or header); null for sessions. */
	keyId: string | null;
	scope: ApiKeyScope | null;
	server: GameServerDoc;
	sessionId: string | null;
	user: SessionUser;
}

interface SocketCaller {
	keyId: string | null;
	scope: ApiKeyScope | null;
	/** v6: the Better Auth session behind a session socket (null: key / pre-v6 ticket). */
	sessionId: string | null;
	user: SessionUser;
}

/**
 * Who opens the socket: a single-use `?ticket=` (v4 F3), an API key
 * header, else the session. Null = 401.
 */
async function socketCaller(
	deps: AppDeps,
	headers: Headers,
	ticket: string | undefined,
	serverId: string
): Promise<SocketCaller | null> {
	if (ticket) {
		const redeemed = await redeemWsTicket(ticket, serverId);
		const user = redeemed ? await findSessionUser(redeemed.userId) : null;
		return redeemed && user
			? {
					keyId: redeemed.keyId,
					scope: redeemed.scope,
					sessionId: redeemed.keyId ? null : redeemed.sessionId,
					user: user as SessionUser,
				}
			: null;
	}
	const token = presentedApiKey(headers);
	if (token) {
		try {
			const { principal, user } = await authenticateApiKey(deps.apiKeys, token);
			return {
				keyId: principal.keyId,
				scope: principal.scope,
				sessionId: null,
				user,
			};
		} catch {
			return null;
		}
	}
	const identity = await getSessionIdentity(deps, headers);
	return identity
		? {
				keyId: null,
				scope: null,
				sessionId: identity.sessionId,
				user: identity.user,
			}
		: null;
}

/**
 * A server DTO re-mapped to a socket's own access; v7 P1: `lastCrash`
 * (console output summary) only with `console.read`.
 */
function withAccess(dto: GameServerDto, access: ServerAccess): GameServerDto {
	if (dto.lastCrash === undefined || hasPermission(access, "console.read")) {
		return { ...dto, access };
	}
	const { lastCrash: _hidden, ...rest } = dto;
	return { ...rest, access };
}

/**
 * What a socket with `access` may receive (F5): console output needs
 * `console.read` (the init scrollback is emptied otherwise), players need
 * `players`, schedules need `schedules`; `server` frames are re-mapped to
 * the socket's own access and (v5) to what its client parses: pre-v5
 * clients (no `plans-v5` in `?caps=`) never get a v5 plan id, which their
 * strict frame parser would drop. Returns null to drop the frame.
 */
export function filterFrame(
	message: ServerSocketMessage,
	access: ServerAccess,
	capabilities: ReadonlySet<ClientCapability> = ALL_CLIENT_CAPABILITIES
): ServerSocketMessage | null {
	switch (message.type) {
		case "console":
			return hasPermission(access, "console.read") ? message : null;
		case "init":
			return {
				...message,
				consoleLines: hasPermission(access, "console.read")
					? message.consoleLines
					: [],
				server: dtoForClient(withAccess(message.server, access), capabilities),
			};
		case "server":
			return {
				...message,
				server: dtoForClient(withAccess(message.server, access), capabilities),
			};
		case "players":
			return hasPermission(access, "players") ? message : null;
		case "schedule":
			return hasPermission(access, "schedules") ? message : null;
		case "backupRecord":
			return hasPermission(access, "backups") ? message : null;
		case "job":
			// v3 H7: raw provisioning output only for `settings` holders.
			return hasPermission(access, "settings") || message.logAppend === ""
				? message
				: { ...message, logAppend: "" };
		default:
			return message;
	}
}

const TRAILING_SLASHES = /\/+$/;

/**
 * Origins accepted on the console WebSocket: the browser CORS origins plus the
 * API's own origins. React Native (iOS cannot override it) sends the socket
 * URL's own origin; a cross-site browser page can never forge that, so CSRF
 * protection against other sites is unaffected.
 */
export function socketOrigins(
	config: Pick<AppConfig, "betterAuthUrl" | "corsOrigins" | "publicApiUrl">
): string[] {
	const origins = [
		...config.corsOrigins,
		config.publicApiUrl,
		config.betterAuthUrl,
	]
		.map((entry) => entry.trim().replace(TRAILING_SLASHES, ""))
		.filter(Boolean);
	return [...new Set(origins)];
}

/**
 * Origin check against cross-site WebSocket hijacking (cookies are
 * SameSite=None). Requests without an Origin (server-side clients, some
 * native stacks) are allowed: they carry no ambient browser credentials from
 * another site. Otherwise the Origin must match one of `allowed`.
 */
export function isAllowedOrigin(
	origin: string | undefined,
	allowed: readonly string[]
): boolean {
	if (!origin) {
		return true;
	}
	const normalized = origin.trim().replace(TRAILING_SLASHES, "");
	return allowed.some((entry) => {
		const plain = entry.trim().replace(TRAILING_SLASHES, "");
		try {
			const a = new URL(plain).origin;
			const b = new URL(normalized).origin;
			// Non-http(s) schemes (tauri://, app://) all have origin "null".
			return a === "null" || b === "null" ? plain === normalized : a === b;
		} catch {
			return plain === normalized;
		}
	});
}

/**
 * Handle one browser frame; returns an error message to send back, if any.
 * `checkKey` runs before any action (not for pings): it re-checks the API
 * key behind the socket and returns false once the socket was closed.
 */
async function handleClientFrame(
	deps: AppDeps,
	serverId: string,
	caller: SocketCaller,
	raw: string,
	checkKey: () => Promise<boolean>
): Promise<string | null> {
	const { user } = caller;
	if (raw.length === 0 || raw.length > MAX_CLIENT_FRAME) {
		return null;
	}
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return "Invalid JSON frame";
	}
	const parsed = ClientSocketMessageSchema.safeParse(json);
	if (!parsed.success) {
		return "Invalid frame";
	}
	const message = parsed.data;
	if (message.type === "ping") {
		return null;
	}
	try {
		if (!(await checkKey())) {
			return null;
		}
		// Re-check access/state on every action (membership may have changed).
		const { access, server: current } = await loadScopedServerAccess(
			serverId,
			user.id,
			caller.scope
		);
		if (message.type === "power") {
			if (!hasPermission(access, "power")) {
				return missingPermissionMessage("power");
			}
			await performPower(deps, current, message.action, user.id);
			return null;
		}
		if (!hasPermission(access, "console.write")) {
			return missingPermissionMessage("console.write");
		}
		const wait = deps.limits.commands.take(user.id);
		if (wait > 0) {
			return `Slow down: retry in ${wait}s`;
		}
		await deps.hub.call(serverId, "console.command", {
			command: message.command,
		});
		return null;
	} catch (error) {
		return toApiHttpError(error).message;
	}
}

/** Scrollback for the `init` frame (empty without `console.read`). */
async function initialConsole(
	deps: Pick<AppDeps, "bus" | "hub">,
	serverId: string,
	access: ServerAccess
): Promise<string[]> {
	if (!hasPermission(access, "console.read")) {
		return [];
	}
	const cached = deps.bus.consoleTail(serverId, CONSOLE_INIT_LINES);
	if (cached.length > 0 || !deps.hub.isConnected(serverId)) {
		return cached;
	}
	try {
		const { lines } = await deps.hub.call(
			serverId,
			"console.history",
			{ lines: CONSOLE_INIT_LINES },
			{ timeoutMs: 5000 }
		);
		return lines;
	} catch {
		return [];
	}
}

interface KeyGuard {
	/** Re-check the key now; false once the socket was closed. */
	check: () => Promise<boolean>;
	start: () => void;
	stop: () => void;
}

/**
 * v4 F3: keeps a socket opened with an API key honest. The key is
 * re-checked before every action, every KEY_RECHECK_MS and at once when it
 * changes (`bus.onKeyChange`): a deleted, disabled or expired key, or one
 * no longer covering the server, closes the socket (`revoke`); a changed
 * scope updates `caller.scope` and the socket's access. Null for sessions.
 */
function keyGuard(
	deps: Pick<AppDeps, "apiKeys" | "bus">,
	serverId: string,
	caller: SocketCaller,
	socket: {
		isRevoked: () => boolean;
		revoke: () => void;
		setAccess: (access: ServerAccess) => void;
	}
): KeyGuard | null {
	const { keyId, user } = caller;
	if (!keyId) {
		return null;
	}
	let timer: ReturnType<typeof setInterval> | null = null;
	let off: (() => void) | null = null;
	const check = async (): Promise<boolean> => {
		if (socket.isRevoked()) {
			return false;
		}
		const scope = await deps.apiKeys.currentScope(user.id, keyId);
		if (socket.isRevoked()) {
			return false;
		}
		if (!scope) {
			socket.revoke();
			return false;
		}
		if (JSON.stringify(scope) === JSON.stringify(caller.scope)) {
			return true;
		}
		caller.scope = scope;
		try {
			const { access } = await loadScopedServerAccess(serverId, user.id, scope);
			socket.setAccess(access);
			return true;
		} catch (error) {
			if (toApiHttpError(error).status >= 500) {
				throw error;
			}
			socket.revoke();
			return false;
		}
	};
	const recheck = () => {
		check().catch((error) =>
			log.warn("api key re-check failed", {
				error: errorMessage(error),
				serverId,
			})
		);
	};
	return {
		check,
		start: () => {
			timer = setInterval(recheck, KEY_RECHECK_MS);
			timer.unref?.();
			off = deps.bus.onKeyChange((changed) => {
				if (changed === keyId) {
					recheck();
				}
			});
		},
		stop: () => {
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
			off?.();
			off = null;
		},
	};
}

/**
 * v6: keeps a socket opened with a session honest. The session is
 * re-checked before every action, every KEY_RECHECK_MS (revocations on
 * other instances) and at once when the user's sessions are revoked
 * (`bus.onSessionsRevoked`): a deleted or expired session closes the
 * socket. Null for API keys and pre-v6 tickets (no session id).
 */
function sessionGuard(
	deps: Pick<AppDeps, "bus">,
	serverId: string,
	caller: SocketCaller,
	socket: { isRevoked: () => boolean; revoke: () => void }
): KeyGuard | null {
	const { keyId, sessionId, user } = caller;
	if (keyId || !sessionId) {
		return null;
	}
	let timer: ReturnType<typeof setInterval> | null = null;
	let off: (() => void) | null = null;
	const check = async (): Promise<boolean> => {
		if (socket.isRevoked()) {
			return false;
		}
		const active = await sessionActive(sessionId);
		if (socket.isRevoked()) {
			return false;
		}
		if (!active) {
			socket.revoke();
			return false;
		}
		return true;
	};
	const recheck = () => {
		check().catch((error) =>
			log.warn("session re-check failed", {
				error: errorMessage(error),
				serverId,
			})
		);
	};
	return {
		check,
		start: () => {
			timer = setInterval(recheck, KEY_RECHECK_MS);
			timer.unref?.();
			off = deps.bus.onSessionsRevoked((revokedUserId) => {
				if (revokedUserId === user.id) {
					recheck();
				}
			});
		},
		stop: () => {
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
			off?.();
			off = null;
		},
	};
}

/** `GET /api/servers/:id/ws` — live panel socket. */
export function createSocketRoutes(deps: AppDeps) {
	const { bus, store } = deps;
	const app = new Hono<{ Variables: { socket: SocketContext } }>();
	const allowedOrigins = socketOrigins(deps.config);

	app.get(
		"/:id/ws",
		async (c, next) => {
			if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
				return c.json(
					errorBody("upgrade_required", "WebSocket upgrade required"),
					426
				);
			}
			if (!isAllowedOrigin(c.req.header("origin"), allowedOrigins)) {
				return c.json(errorBody("forbidden", "Origin not allowed"), 403);
			}
			const caller = await socketCaller(
				deps,
				c.req.raw.headers,
				c.req.query(WS_TICKET_QUERY_PARAM),
				c.req.param("id")
			);
			if (!caller) {
				return c.json(errorBody("unauthorized", "Sign in required"), 401);
			}
			try {
				const { access, server } = await loadScopedServerAccess(
					c.req.param("id"),
					caller.user.id,
					caller.scope
				);
				c.set("socket", {
					access,
					capabilities: clientCapabilitiesFrom(
						c.req.query(CLIENT_CAPABILITIES_QUERY)
					),
					server,
					...caller,
				});
			} catch (error) {
				const http = toApiHttpError(error);
				return c.json(errorBody(http.code, http.message), http.status);
			}
			await next();
		},
		upgradeWebSocket((c) => {
			const context = c.get("socket") as SocketContext;
			const { server, user } = context;
			const caller: SocketCaller = {
				keyId: context.keyId,
				scope: context.scope,
				sessionId: context.sessionId,
				user,
			};
			let { access } = context;
			const { capabilities } = context;
			const serverId = server._id.toString();
			let unsubscribe: (() => void) | null = null;
			let ready = false;
			let revoked = false;
			const backlog: ServerSocketMessage[] = [];

			const send = (ws: WSContext, message: ServerSocketMessage) => {
				if (revoked) {
					return;
				}
				const filtered =
					message.type === "access"
						? message
						: filterFrame(message, access, capabilities);
				if (!filtered) {
					return;
				}
				try {
					ws.send(JSON.stringify(filtered));
				} catch {
					// Socket closing.
				}
			};
			let guard: KeyGuard | null = null;
			const cleanup = () => {
				unsubscribe?.();
				unsubscribe = null;
				guard?.stop();
				guard = null;
			};
			const onAccess = (ws: WSContext, raw: ServerAccess | null) => {
				const next =
					raw && caller.scope ? apiKeyAccess(raw, caller.scope, serverId) : raw;
				send(ws, { access: next, type: "access" });
				if (next) {
					access = next;
					return;
				}
				revoked = true;
				cleanup();
				try {
					ws.close(CLOSE_ACCESS_REMOVED, "access removed");
				} catch {
					// Already closed.
				}
			};
			return {
				onClose() {
					cleanup();
				},
				onError() {
					cleanup();
				},
				async onMessage(event, ws) {
					if (revoked) {
						return;
					}
					const raw = typeof event.data === "string" ? event.data : "";
					const problem = await runAsActor(
						{
							actorType: caller.keyId ? "api_key" : "user",
							keyId: caller.keyId,
						},
						() =>
							handleClientFrame(
								deps,
								serverId,
								caller,
								raw,
								async () => (await guard?.check()) ?? !revoked
							)
					);
					if (problem) {
						send(ws, { message: problem, type: "error" });
					}
				},
				async onOpen(_event, ws) {
					const handle = {
						isRevoked: () => revoked,
						revoke: () => onAccess(ws, null),
						setAccess: (next: ServerAccess) => {
							access = next;
							send(ws, { access: next, type: "access" });
						},
					};
					guard =
						keyGuard(deps, serverId, caller, handle) ??
						sessionGuard(deps, serverId, caller, handle);
					guard?.start();
					unsubscribe = bus.subscribe(
						serverId,
						(message) => {
							if (message.type === "access") {
								onAccess(ws, message.access);
							} else if (ready) {
								send(ws, message);
							} else if (backlog.length < 1000) {
								backlog.push(message);
							}
						},
						user.id
					);
					try {
						const fresh = (await store.findById(serverId)) ?? server;
						const consoleLines = await initialConsole(deps, serverId, access);
						send(ws, {
							consoleLines,
							server: store.fullDto(fresh, access),
							stats: bus.getStats(serverId),
							type: "init",
						});
					} catch (error) {
						log.warn("socket init failed", {
							error: errorMessage(error),
							serverId,
						});
						send(ws, { message: "Failed to load server state", type: "error" });
					}
					ready = true;
					const disk = bus.getDisk(serverId);
					if (disk && disk.level !== null) {
						send(ws, disk);
					}
					for (const message of backlog.splice(0)) {
						if (message.type !== "console") {
							send(ws, message);
						}
					}
				},
			};
		})
	);

	return app;
}
