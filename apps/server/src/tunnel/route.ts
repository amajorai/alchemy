import { isObjectIdString } from "@alchemy/db/ids";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { AGENT_CONNECT_PATH } from "@alchemy/shared/protocol";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";

import { errorBody } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { matchTokenHash } from "../lib/tokens";
import type { AgentConnection, TunnelHub } from "./hub";

const log = createLogger("tunnel.route");

const BEARER = /^Bearer\s+(.+)$/i;

interface AgentAuth {
	serverId: string;
	usedNextToken: boolean;
}

/** Authenticate an agent upgrade request. Returns null when rejected. */
export async function authenticateAgent(
	headers: Headers
): Promise<AgentAuth | null> {
	const token = BEARER.exec(headers.get("authorization") ?? "")?.[1]?.trim();
	const serverId = headers.get("x-server-id")?.trim();
	if (!(token && serverId && isObjectIdString(serverId))) {
		return null;
	}
	const server = await GameServer.findById(serverId)
		.select({ agentTokenHash: 1, agentTokenHashNext: 1, status: 1 })
		.lean()
		.exec();
	if (!server || server.status === "deleted") {
		return null;
	}
	const match = matchTokenHash(token, [
		server.agentTokenHash,
		server.agentTokenHashNext,
	]);
	if (match < 0) {
		return null;
	}
	return { serverId, usedNextToken: match === 1 };
}

/** `GET /agent/v1/connect` — agent tunnel (auth checked before the upgrade). */
export function createTunnelRoutes(hub: TunnelHub) {
	const app = new Hono<{ Variables: { agentAuth: AgentAuth } }>();
	app.get(
		AGENT_CONNECT_PATH,
		async (c, next) => {
			if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
				return c.json(
					errorBody("upgrade_required", "WebSocket upgrade required"),
					426
				);
			}
			const auth = await authenticateAgent(c.req.raw.headers);
			if (!auth) {
				log.warn("rejected agent connection", {
					serverId: c.req.header("x-server-id") ?? null,
				});
				return c.json(
					errorBody("unauthorized", "Invalid agent credentials"),
					401
				);
			}
			c.set("agentAuth", auth);
			await next();
		},
		upgradeWebSocket((c) => {
			const auth = c.get("agentAuth") as AgentAuth;
			let conn: AgentConnection | null = null;
			return {
				onClose() {
					if (conn) {
						hub.handleClose(conn, "socket closed").catch(() => undefined);
					}
				},
				onError() {
					if (conn) {
						hub.handleClose(conn, "socket error").catch(() => undefined);
					}
				},
				onMessage(event) {
					if (!conn) {
						return;
					}
					const { data } = event;
					const text =
						typeof data === "string"
							? data
							: new TextDecoder().decode(data as ArrayBuffer);
					hub.handleMessage(conn, text).catch(() => undefined);
				},
				onOpen(_event, ws) {
					conn = hub.attach(
						auth.serverId,
						{
							close: (code, reason) => ws.close(code, reason),
							send: (data) => ws.send(data),
						},
						{ usedNextToken: auth.usedNextToken }
					);
				},
			};
		})
	);
	return app;
}
