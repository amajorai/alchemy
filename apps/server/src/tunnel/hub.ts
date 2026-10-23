import {
	AGENT_FEATURES,
	AGENT_PROTOCOL_VERSION,
	type AgentEvent,
	type AgentFeature,
	type AgentToControlMessage,
	AgentToControlMessageSchema,
	type GameRuntimeConfig,
	HEARTBEAT_INTERVAL_MS,
	type RpcMethod,
	type RpcParams,
	type RpcResult,
} from "@alchemy/shared/protocol";

import { createLogger, errorMessage } from "../lib/logger";
import { type RpcCallOptions, RpcClient, RpcError } from "./rpc";

const log = createLogger("tunnel");

/** Events an agent may send between hello and welcome (its offline buffer). */
const MAX_PENDING_EVENTS = 2000;

/** What the hub needs from a server-side WebSocket. */
export interface AgentSocket {
	close: (code?: number, reason?: string) => void;
	send: (data: string) => void;
}

export type HelloMessage = Extract<AgentToControlMessage, { type: "hello" }>;

export interface ConnectionMeta {
	/**
	 * Capabilities from `hello.features` (unknown entries dropped). Empty for
	 * pre-v2 agents and until the hello was processed.
	 */
	features?: AgentFeature[];
	/** True when the agent authenticated with the freshly rotated (pending) token. */
	usedNextToken: boolean;
}

const KNOWN_FEATURES = new Set<string>(AGENT_FEATURES);

/** Keep only features this control plane knows. */
export function parseFeatures(
	features: readonly string[] | undefined
): AgentFeature[] {
	return (features ?? []).filter((feature): feature is AgentFeature =>
		KNOWN_FEATURES.has(feature)
	);
}

export interface AgentConnection {
	readonly connectedAt: number;
	/** Tail of the per-connection event chain: events are applied in arrival order. */
	eventChain: Promise<void>;
	lastMessageAt: number;
	readonly meta: ConnectionMeta;
	missedBeats: number;
	/** Events received before `welcome`, replayed once the connection is ready. */
	pendingEvents: AgentEvent[];
	/** True once `welcome` has been sent; RPCs are only allowed afterwards. */
	ready: boolean;
	readonly rpc: RpcClient;
	readonly serverId: string;
	readonly socket: AgentSocket;
}

/** Persistence / business hooks, implemented against Mongo in `agent-hooks.ts`. */
export interface TunnelHooks {
	onDisconnect: (serverId: string, reason: string) => Promise<void> | void;
	onEvent: (serverId: string, event: AgentEvent) => Promise<void> | void;
	/** Persist the hello; return the runtime config to send, or null to reject the agent. */
	onHello: (
		serverId: string,
		hello: HelloMessage,
		meta: ConnectionMeta
	) => Promise<GameRuntimeConfig | null>;
	/** Called after `welcome` was sent (e.g. to seed console scrollback). */
	onReady?: (serverId: string) => Promise<void> | void;
}

export interface TunnelHubOptions {
	heartbeatMs?: number;
	maxMissedBeats?: number;
}

/** WebSocket close codes used by the control plane. */
export const CLOSE_REPLACED = 4000;
export const CLOSE_HEARTBEAT = 4001;
export const CLOSE_REJECTED = 4003;
export const CLOSE_PROTOCOL = 4002;

/**
 * Registry of live agent tunnels (one per server; a new connection replaces
 * the old one), typed RPC over them, heartbeats and event dispatch.
 */
export class TunnelHub {
	private readonly connections = new Map<string, AgentConnection>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private heartbeat: ReturnType<typeof setInterval> | null = null;
	private readonly heartbeatMs: number;
	private readonly maxMissed: number;
	private readonly hooks: TunnelHooks;

	constructor(hooks: TunnelHooks, options: TunnelHubOptions = {}) {
		this.hooks = hooks;
		this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
		this.maxMissed = options.maxMissedBeats ?? 3;
	}

	start(): void {
		if (!this.heartbeat) {
			this.heartbeat = setInterval(() => this.beat(), this.heartbeatMs);
		}
	}

	stop(): void {
		if (this.heartbeat) {
			clearInterval(this.heartbeat);
			this.heartbeat = null;
		}
		for (const conn of [...this.connections.values()]) {
			this.drop(conn, "control plane shutting down", 1001);
		}
	}

	connectedServerIds(): string[] {
		return [...this.connections.values()]
			.filter((c) => c.ready)
			.map((c) => c.serverId);
	}

	isConnected(serverId: string): boolean {
		return this.connections.get(serverId)?.ready === true;
	}

	/** Whether the connected agent advertised `feature` (false when offline). */
	hasFeature(serverId: string, feature: AgentFeature): boolean {
		const conn = this.connections.get(serverId);
		return conn?.ready === true && (conn.meta.features ?? []).includes(feature);
	}

	/** Register a freshly upgraded socket, replacing any previous tunnel for the server. */
	attach(
		serverId: string,
		socket: AgentSocket,
		meta: ConnectionMeta
	): AgentConnection {
		const previous = this.connections.get(serverId);
		const now = Date.now();
		const conn: AgentConnection = {
			connectedAt: now,
			eventChain: Promise.resolve(),
			lastMessageAt: now,
			meta,
			missedBeats: 0,
			pendingEvents: [],
			ready: false,
			rpc: new RpcClient(socket),
			serverId,
			socket,
		};
		this.connections.set(serverId, conn);
		if (previous) {
			log.info("agent connection replaced", { serverId });
			previous.rpc.close(new RpcError("agent_offline", "Agent reconnected"));
			try {
				previous.socket.close(CLOSE_REPLACED, "replaced by a newer connection");
			} catch {
				// Already closed.
			}
		}
		return conn;
	}

	async handleMessage(conn: AgentConnection, raw: string): Promise<void> {
		conn.lastMessageAt = Date.now();
		conn.missedBeats = 0;
		let message: AgentToControlMessage;
		try {
			const parsed = AgentToControlMessageSchema.safeParse(JSON.parse(raw));
			if (!parsed.success) {
				log.warn("invalid agent frame", { serverId: conn.serverId });
				return;
			}
			message = parsed.data;
		} catch {
			log.warn("unparseable agent frame", { serverId: conn.serverId });
			return;
		}
		switch (message.type) {
			case "hello":
				await this.onHello(conn, message);
				return;
			case "rpc_result":
				conn.rpc.handleResult(message);
				return;
			case "pong":
				return;
			case "event":
				if (this.connections.get(conn.serverId) !== conn) {
					return;
				}
				if (!conn.ready) {
					// The agent drains its offline buffer right after hello; keep those
					// events until the hello is processed instead of dropping them.
					conn.pendingEvents.push(message.payload);
					if (conn.pendingEvents.length > MAX_PENDING_EVENTS) {
						conn.pendingEvents.shift();
					}
					return;
				}
				await this.enqueueEvent(conn, message.payload);
				return;
			default:
				return;
		}
	}

	/**
	 * Apply agent events one at a time per connection (frames are handled
	 * concurrently otherwise, so e.g. stopping/stopped writes could land out of
	 * order). Only events are chained: hello/rpc_result must not wait on them.
	 */
	private enqueueEvent(
		conn: AgentConnection,
		event: AgentEvent
	): Promise<void> {
		const run = conn.eventChain.then(async () => {
			try {
				await this.hooks.onEvent(conn.serverId, event);
			} catch (error) {
				log.error("agent event handler failed", {
					error: errorMessage(error),
					event: event.event,
					serverId: conn.serverId,
				});
			}
		});
		conn.eventChain = run;
		return run;
	}

	/** Socket closed (by either side). Only the current connection triggers offline handling. */
	async handleClose(conn: AgentConnection, reason = "closed"): Promise<void> {
		conn.rpc.close();
		if (this.connections.get(conn.serverId) !== conn) {
			return;
		}
		this.connections.delete(conn.serverId);
		try {
			await this.hooks.onDisconnect(conn.serverId, reason);
		} catch (error) {
			log.error("disconnect handler failed", {
				error: errorMessage(error),
				serverId: conn.serverId,
			});
		}
	}

	/** Close the tunnel for a server (e.g. on destroy). */
	disconnect(serverId: string, reason: string): void {
		const conn = this.connections.get(serverId);
		if (conn) {
			this.drop(conn, reason, 1000);
		}
	}

	call<M extends RpcMethod>(
		serverId: string,
		method: M,
		params: RpcParams<M>,
		options?: RpcCallOptions
	): Promise<RpcResult<M>> {
		const conn = this.connections.get(serverId);
		if (!conn?.ready) {
			return Promise.reject(
				new RpcError("agent_offline", "Agent is not connected")
			);
		}
		return conn.rpc.call(method, params, options);
	}

	/** Resolve true once the server's agent is connected and welcomed (false on timeout). */
	waitForConnection(
		serverId: string,
		timeoutMs: number,
		signal?: AbortSignal
	): Promise<boolean> {
		if (this.isConnected(serverId)) {
			return Promise.resolve(true);
		}
		return new Promise((resolve) => {
			let set = this.waiters.get(serverId);
			if (!set) {
				set = new Set();
				this.waiters.set(serverId, set);
			}
			const finish = (value: boolean) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.waiters.get(serverId)?.delete(onReady);
				resolve(value);
			};
			const onReady = () => finish(true);
			const onAbort = () => finish(false);
			const timer = setTimeout(() => finish(false), timeoutMs);
			signal?.addEventListener("abort", onAbort, { once: true });
			set.add(onReady);
		});
	}

	private async onHello(
		conn: AgentConnection,
		hello: HelloMessage
	): Promise<void> {
		if (hello.serverId !== conn.serverId) {
			this.drop(conn, "server id mismatch", CLOSE_REJECTED);
			return;
		}
		if (hello.protocolVersion !== AGENT_PROTOCOL_VERSION) {
			log.warn("agent protocol version mismatch", {
				agent: hello.protocolVersion,
				control: AGENT_PROTOCOL_VERSION,
				serverId: conn.serverId,
			});
		}
		conn.meta.features = parseFeatures(hello.features);
		let config: GameRuntimeConfig | null;
		try {
			config = await this.hooks.onHello(conn.serverId, hello, conn.meta);
		} catch (error) {
			log.error("hello handler failed", {
				error: errorMessage(error),
				serverId: conn.serverId,
			});
			this.drop(conn, "internal error", 1011);
			return;
		}
		if (this.connections.get(conn.serverId) !== conn) {
			return;
		}
		if (!config) {
			this.drop(conn, "server not provisioned", CLOSE_REJECTED);
			return;
		}
		conn.socket.send(
			JSON.stringify({
				config,
				protocolVersion: AGENT_PROTOCOL_VERSION,
				type: "welcome",
			})
		);
		conn.ready = true;
		const pending = conn.pendingEvents.splice(0);
		for (const event of pending) {
			this.enqueueEvent(conn, event).catch(() => undefined);
		}
		log.info("agent connected", {
			agentVersion: hello.agentVersion,
			serverId: conn.serverId,
		});
		for (const notify of [...(this.waiters.get(conn.serverId) ?? [])]) {
			notify();
		}
		try {
			await this.hooks.onReady?.(conn.serverId);
		} catch (error) {
			log.warn("ready handler failed", {
				error: errorMessage(error),
				serverId: conn.serverId,
			});
		}
	}

	private beat(): void {
		const now = Date.now();
		for (const conn of [...this.connections.values()]) {
			if (conn.missedBeats >= this.maxMissed) {
				log.warn("agent missed heartbeats", {
					missed: conn.missedBeats,
					serverId: conn.serverId,
				});
				this.drop(conn, "heartbeat timeout", CLOSE_HEARTBEAT);
				continue;
			}
			conn.missedBeats += 1;
			try {
				conn.socket.send(JSON.stringify({ ts: now, type: "ping" }));
			} catch {
				this.drop(conn, "send failed", CLOSE_HEARTBEAT);
			}
		}
	}

	private drop(conn: AgentConnection, reason: string, code: number): void {
		try {
			conn.socket.close(code, reason);
		} catch {
			// Ignore.
		}
		// Bun may not deliver a close event for sockets we close ourselves in all cases.
		this.handleClose(conn, reason).catch(() => undefined);
	}
}
