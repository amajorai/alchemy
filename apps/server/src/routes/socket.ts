import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import {
	ClientSocketMessageSchema,
	type ServerSocketMessage,
} from "@alchemy/shared/api";
import { hasPermission, type ServerAccess } from "@alchemy/shared/permissions";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import type { WSContext } from "hono/ws";
import type { AppConfig } from "../config";
import { errorBody, toApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { loadServerAccess, missingPermissionMessage } from "../services/access";
import { performPower } from "../services/power";
import { getSessionUser } from "../services/session";
import type { AppDeps, SessionUser } from "../types";

const log = createLogger("routes.socket");

const CONSOLE_INIT_LINES = 500;
const MAX_CLIENT_FRAME = 16 * 1024;
/** Close code when the user's access to the server was removed (F5). */
export const CLOSE_ACCESS_REMOVED = 4403;

interface SocketContext {
	access: ServerAccess;
	server: GameServerDoc;
	user: SessionUser;
}

/**
 * What a socket with `access` may receive (F5): console output needs
 * `console.read` (the init scrollback is emptied otherwise), players need
 * `players`, schedules need `schedules`; `server` frames are re-mapped to
 * the socket's own access. Returns null to drop the frame.
 */
export function filterFrame(
	message: ServerSocketMessage,
	access: ServerAccess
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
				server: { ...message.server, access },
			};
		case "server":
			return { ...message, server: { ...message.server, access } };
		case "players":
			return hasPermission(access, "players") ? message : null;
		case "schedule":
			return hasPermission(access, "schedules") ? message : null;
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

/** Handle one browser frame; returns an error message to send back, if any. */
async function handleClientFrame(
	deps: AppDeps,
	serverId: string,
	user: SessionUser,
	raw: string
): Promise<string | null> {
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
		// Re-check access/state on every action (membership may have changed).
		const { access, server: current } = await loadServerAccess(
			serverId,
			user.id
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
			const user = await getSessionUser(deps, c.req.raw.headers);
			if (!user) {
				return c.json(errorBody("unauthorized", "Sign in required"), 401);
			}
			try {
				const { access, server } = await loadServerAccess(
					c.req.param("id"),
					user.id
				);
				c.set("socket", { access, server, user });
			} catch (error) {
				const http = toApiHttpError(error);
				return c.json(errorBody(http.code, http.message), http.status);
			}
			await next();
		},
		upgradeWebSocket((c) => {
			const context = c.get("socket") as SocketContext;
			const { server, user } = context;
			let { access } = context;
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
					message.type === "access" ? message : filterFrame(message, access);
				if (!filtered) {
					return;
				}
				try {
					ws.send(JSON.stringify(filtered));
				} catch {
					// Socket closing.
				}
			};
			const onAccess = (ws: WSContext, next: ServerAccess | null) => {
				send(ws, { access: next, type: "access" });
				if (next) {
					access = next;
					return;
				}
				revoked = true;
				unsubscribe?.();
				unsubscribe = null;
				try {
					ws.close(CLOSE_ACCESS_REMOVED, "access removed");
				} catch {
					// Already closed.
				}
			};

			return {
				onClose() {
					unsubscribe?.();
					unsubscribe = null;
				},
				onError() {
					unsubscribe?.();
					unsubscribe = null;
				},
				async onMessage(event, ws) {
					if (revoked) {
						return;
					}
					const raw = typeof event.data === "string" ? event.data : "";
					const problem = await handleClientFrame(deps, serverId, user, raw);
					if (problem) {
						send(ws, { message: problem, type: "error" });
					}
				},
				async onOpen(_event, ws) {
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
							server: store.toDto(fresh, access),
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
