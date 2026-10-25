import { randomBytes } from "node:crypto";
import { WsTicket } from "@alchemy/db/models/ws-ticket.model";
import {
	type ApiKeyScope,
	ApiKeyScopeSchema,
	WS_TICKET_BYTES,
	WS_TICKET_PREFIX,
	WS_TICKET_QUERY_PARAM,
	WS_TICKET_TTL_SECONDS,
	type WsTicketResponse,
} from "@alchemy/shared/api-keys";
import { hashToken } from "../lib/tokens";

export interface RedeemedTicket {
	keyId: string | null;
	scope: ApiKeyScope | null;
	/** v6: the session behind a session ticket (null: API key / pre-v6). */
	sessionId: string | null;
	userId: string;
}

/**
 * Issue a single-use WebSocket ticket (v4 F3) for `serverId`. Only its
 * sha256 is stored; it expires after WS_TICKET_TTL_SECONDS.
 */
export async function issueWsTicket(input: {
	keyId: string | null;
	now?: Date;
	scope: ApiKeyScope | null;
	serverId: string;
	sessionId?: string | null;
	userId: string;
}): Promise<WsTicketResponse> {
	const now = input.now ?? new Date();
	const ticket = `${WS_TICKET_PREFIX}${randomBytes(WS_TICKET_BYTES).toString("base64url")}`;
	const expireAt = new Date(now.getTime() + WS_TICKET_TTL_SECONDS * 1000);
	await WsTicket.create({
		_id: hashToken(ticket),
		expireAt,
		keyId: input.keyId,
		scope: input.scope,
		serverId: input.serverId,
		sessionId: input.keyId ? null : (input.sessionId ?? null),
		userId: input.userId,
	});
	return {
		expiresAt: expireAt.toISOString(),
		ticket,
		url: `/api/servers/${encodeURIComponent(input.serverId)}/ws?${WS_TICKET_QUERY_PARAM}=${encodeURIComponent(ticket)}`,
	};
}

/**
 * Redeem a ticket for `serverId` (deleted on first use; expired or other
 * servers' tickets are refused). The TTL index removes unused ones.
 */
export async function redeemWsTicket(
	ticket: string,
	serverId: string,
	now = new Date()
): Promise<RedeemedTicket | null> {
	if (!ticket.startsWith(WS_TICKET_PREFIX) || ticket.length > 128) {
		return null;
	}
	const doc = await WsTicket.findOneAndDelete({
		_id: hashToken(ticket),
		expireAt: { $gt: now },
		serverId,
	})
		.lean()
		.exec();
	if (!doc) {
		return null;
	}
	const scope = doc.scope ? ApiKeyScopeSchema.safeParse(doc.scope) : null;
	if (scope && !scope.success) {
		return null;
	}
	return {
		keyId: doc.keyId ?? null,
		scope: scope ? scope.data : null,
		sessionId: doc.sessionId ?? null,
		userId: doc.userId,
	};
}
