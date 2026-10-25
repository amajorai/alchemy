import { isObjectIdString } from "@alchemy/db/ids";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { AGENT_CONNECT_PATH } from "@alchemy/shared/protocol";
import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";

import { clientIp, ipMatches, rateLimitKey } from "../lib/client-ip";
import { errorBody } from "../lib/errors";
import { createLogger } from "../lib/logger";
import type { TokenBucketLimiter } from "../lib/rate-limit";
import { matchTokenHash } from "../lib/tokens";
import type { AgentConnection, TunnelHub } from "./hub";

const log = createLogger("tunnel.route");

const BEARER = /^Bearer\s+(.+)$/i;

interface AgentAuth {
	/** Addresses the agent may dial from under AGENT_IP_BINDING (v3 H10). */
	knownIps: (string | null)[];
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
		.select({
			agentPublicIpv4: 1,
			agentRemoteIp: 1,
			agentTokenHash: 1,
			agentTokenHashNext: 1,
			ipv4: 1,
			ipv6: 1,
			status: 1,
		})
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
	return {
		knownIps: [
			server.agentRemoteIp ?? null,
			server.agentPublicIpv4 ?? null,
			server.ipv4 ?? null,
			server.ipv6 ?? null,
		],
		serverId,
		usedNextToken: match === 1,
	};
}

export type IpBindingDecision = "accept" | "reject";

/**
 * AGENT_IP_BINDING (v3 H10). A tunnel authenticated with the current token
 * must come from an address recorded for the server (last tunnel address,
 * VM primary IPv4, Floating IP, or the IPv6 /64). A freshly provisioned VM
 * (rotated "next" token) and servers without a recorded tunnel address
 * (first connect, pre-v3 agents) are accepted; a non-matching replacement
 * is refused, never while it would replace a healthy tunnel.
 */
export function ipBindingDecision(input: {
	auth: AgentAuth;
	healthyTunnel: boolean;
	remoteIp: string;
}): IpBindingDecision {
	const { auth, healthyTunnel, remoteIp } = input;
	if (!remoteIp || ipMatches(remoteIp, auth.knownIps)) {
		return "accept";
	}
	if (healthyTunnel) {
		return "reject";
	}
	const recorded = auth.knownIps[0] !== null;
	return auth.usedNextToken || !recorded ? "accept" : "reject";
}

export interface TunnelRouteOptions {
	/** Per-IP limiter of failed authentications (401s), shared with the waker API. */
	authFailures?: TokenBucketLimiter;
	/** AGENT_IP_BINDING. */
	ipBinding?: boolean;
}

/** `GET /agent/v1/connect` — agent tunnel (auth checked before the upgrade). */
export function createTunnelRoutes(
	hub: TunnelHub,
	options: TunnelRouteOptions = {}
) {
	const app = new Hono<{
		Variables: { agentAuth: AgentAuth; agentIp: string };
	}>();
	app.get(
		AGENT_CONNECT_PATH,
		async (c, next) => {
			if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
				return c.json(
					errorBody("upgrade_required", "WebSocket upgrade required"),
					426
				);
			}
			const ip = clientIp(c);
			const blocked = ip
				? (options.authFailures?.peek(rateLimitKey(ip)) ?? 0)
				: 0;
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
			const auth = await authenticateAgent(c.req.raw.headers);
			if (!auth) {
				if (ip) {
					options.authFailures?.take(rateLimitKey(ip));
				}
				log.warn("rejected agent connection", {
					ip: ip || null,
					serverId: c.req.header("x-server-id") ?? null,
				});
				return c.json(
					errorBody("unauthorized", "Invalid agent credentials"),
					401
				);
			}
			if (
				options.ipBinding &&
				ipBindingDecision({
					auth,
					healthyTunnel: hub.hasHealthyConnection(auth.serverId),
					remoteIp: ip,
				}) === "reject"
			) {
				log.warn("agent connection from an unbound address refused", {
					ip,
					serverId: auth.serverId,
				});
				return c.json(
					errorBody(
						"forbidden",
						"This agent token is bound to another address"
					),
					403
				);
			}
			c.set("agentAuth", auth);
			c.set("agentIp", ip);
			await next();
		},
		upgradeWebSocket((c) => {
			const auth = c.get("agentAuth") as AgentAuth;
			const remoteIp = (c.get("agentIp") as string | undefined) || null;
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
						{ remoteIp, usedNextToken: auth.usedNextToken }
					);
				},
			};
		})
	);
	return app;
}
