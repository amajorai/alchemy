import mongoose, { type Model } from "mongoose";

const { Schema } = mongoose;

/**
 * Single-use WebSocket ticket (v4 F3): `_id` is sha256(ticket); deleted
 * when used (`findOneAndDelete`) or by the TTL index at `expireAt`.
 */
export interface WsTicketFields {
	_id: string;
	expireAt: Date;
	/** API key that requested it; null for sessions. */
	keyId: string | null;
	/** Snapshot of the key scope (re-intersected with live access per frame). */
	scope: unknown;
	serverId: string;
	/**
	 * v6: Better Auth session that requested it (its socket closes when the
	 * session is revoked); null for API keys and pre-v6 tickets.
	 */
	sessionId?: string | null;
	userId: string;
}

const wsTicketSchema = new Schema<WsTicketFields>(
	{
		_id: { required: true, type: String },
		expireAt: { required: true, type: Date },
		keyId: { default: null, type: String },
		scope: { default: null, type: Schema.Types.Mixed },
		serverId: { required: true, type: String },
		sessionId: { default: null, type: String },
		userId: { required: true, type: String },
	},
	{ collection: "ws_tickets", versionKey: false }
);

wsTicketSchema.index(
	{ expireAt: 1 },
	{ expireAfterSeconds: 0, name: "expireAt_ttl" }
);

export const WsTicket: Model<WsTicketFields> =
	(mongoose.models.WsTicket as Model<WsTicketFields> | undefined) ??
	mongoose.model<WsTicketFields>("WsTicket", wsTicketSchema);
