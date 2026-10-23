import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import {
	ClientSocketMessageSchema,
	type ServerSocketMessage,
} from "@alchemy/shared/api";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import type { WSContext } from "hono/ws";

import { errorBody, toApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { assertOwnership, loadOwnedServer } from "../services/ownership";
import { performPower } from "../services/power";
import { getSessionUser } from "../services/session";
import type { AppDeps, SessionUser } from "../types";

const log = createLogger("routes.socket");

const CONSOLE_INIT_LINES = 500;
const MAX_CLIENT_FRAME = 16 * 1024;

interface SocketContext {
	server: GameServerDoc;
	user: SessionUser;
}

/** Origin check against cross-site WebSocket hijacking (cookies are SameSite=None). */
export function isAllowedOrigin(
	origin: string | undefined,
	allowed: readonly string[]
): boolean {
	if (!origin) {
		// Native apps and server-side clients send no Origin.
		return true;
	}
	return allowed.some((entry) => {
		try {
			return new URL(entry).origin === new URL(origin).origin;
		} catch {
			return entry === origin;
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
		// Re-check ownership/state on every action (the server may have been deleted).
		const current = assertOwnership(
			await deps.store.findById(serverId),
			user.id
		);
		if (message.type === "power") {
			await performPower(deps, current, message.action, user.id);
			return null;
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

/** `GET /api/servers/:id/ws` — live panel socket. */
export function createSocketRoutes(deps: AppDeps) {
	const { bus, hub, store } = deps;
	const app = new Hono<{ Variables: { socket: SocketContext } }>();

	app.get(
		"/:id/ws",
		async (c, next) => {
			if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
				return c.json(
					errorBody("upgrade_required", "WebSocket upgrade required"),
					426
				);
			}
			if (!isAllowedOrigin(c.req.header("origin"), deps.config.corsOrigins)) {
				return c.json(errorBody("forbidden", "Origin not allowed"), 403);
			}
			const user = await getSessionUser(deps, c.req.raw.headers);
			if (!user) {
				return c.json(errorBody("unauthorized", "Sign in required"), 401);
			}
			try {
				const server = await loadOwnedServer(c.req.param("id"), user.id);
				c.set("socket", { server, user });
			} catch (error) {
				const http = toApiHttpError(error);
				return c.json(errorBody(http.code, http.message), http.status);
			}
			await next();
		},
		upgradeWebSocket((c) => {
			const { server, user } = c.get("socket") as SocketContext;
			const serverId = server._id.toString();
			let unsubscribe: (() => void) | null = null;
			let ready = false;
			const backlog: ServerSocketMessage[] = [];

			const send = (ws: WSContext, message: ServerSocketMessage) => {
				try {
					ws.send(JSON.stringify(message));
				} catch {
					// Socket closing.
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
					const raw = typeof event.data === "string" ? event.data : "";
					const problem = await handleClientFrame(deps, serverId, user, raw);
					if (problem) {
						send(ws, { message: problem, type: "error" });
					}
				},
				async onOpen(_event, ws) {
					unsubscribe = bus.subscribe(serverId, (message) => {
						if (ready) {
							send(ws, message);
						} else if (backlog.length < 1000) {
							backlog.push(message);
						}
					});
					try {
						const fresh = (await store.findById(serverId)) ?? server;
						let consoleLines = bus.consoleTail(serverId, CONSOLE_INIT_LINES);
						if (consoleLines.length === 0 && hub.isConnected(serverId)) {
							try {
								consoleLines = (
									await hub.call(
										serverId,
										"console.history",
										{ lines: CONSOLE_INIT_LINES },
										{ timeoutMs: 5000 }
									)
								).lines;
							} catch {
								consoleLines = [];
							}
						}
						send(ws, {
							consoleLines,
							server: store.toDto(fresh),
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
