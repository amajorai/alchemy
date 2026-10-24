import {
	AGENT_FEATURES,
	AGENT_MAX_PAYLOAD_BYTES,
	AGENT_MAX_PENDING_REQUESTS,
	AGENT_MAX_RPC_RESULT_BYTES,
	AGENT_PROTOCOL_VERSION,
	AGENT_RATE_LIMIT_BYTES_PER_SECOND,
	AGENT_RATE_LIMIT_MESSAGES_PER_SECOND,
	type AgentEvent,
	type AgentFeature,
	type AgentRequestMethod,
	AgentRequestMethods,
	type AgentToControlMessage,
	AgentToControlMessageSchema,
	CONTROL_FEATURES,
	type GameRuntimeConfig,
	HEARTBEAT_INTERVAL_MS,
	RPC_METHOD_FEATURES,
	type RpcErrorCode,
	type RpcMethod,
	type RpcParams,
	type RpcResult,
} from "@alchemy/shared/protocol";

import { createLogger, errorMessage } from "../lib/logger";
import {
	FeatureMissingError,
	type RpcCallOptions,
	RpcClient,
	RpcError,
} from "./rpc";

const log = createLogger("tunnel");

/** Events an agent may send between hello and welcome (its offline buffer). */
const MAX_PENDING_EVENTS = 2000;
/** ...and at most this many bytes of them (v3 H10). */
export const MAX_PENDING_EVENT_BYTES = 4 * 1024 * 1024;
/** Token bucket burst: 2 seconds worth of the per-second rates. */
const RATE_BURST_SECONDS = 2;
/** Violations (dropped frames) are counted over this sliding window... */
export const VIOLATION_WINDOW_MS = 10_000;
/** ...and the tunnel is closed once this many frames were dropped in it... */
export const MAX_DROPPED_FRAMES = 50;
/** ...or this many oversized frames arrived in it. */
export const MAX_OVERSIZED_FRAMES = 3;
/**
 * Reconnect allowance: right after connecting, an agent flushes the events
 * it buffered while offline (up to 1000 in the agent). Frames within this
 * window and budget are not charged to the rate buckets, so a reconnect
 * after an outage is never mistaken for a flood.
 */
export const FLUSH_WINDOW_MS = 30_000;
export const FLUSH_ALLOWANCE_FRAMES = 1500;
export const FLUSH_ALLOWANCE_BYTES = 64 * 1024 * 1024;
/** A healthy tunnel answered the last heartbeat (missed at most one). */
const HEALTHY_MAX_MISSED_BEATS = 1;
/** Cheap shape check of an oversized `rpc_result` frame (agent key order: id first, type last). */
const RPC_RESULT_HEAD = /^\{"id":"([^"\\]{1,128})"/;
const RPC_RESULT_TAIL = '"type":"rpc_result"}';

/** v4: agent `request` frames per connection: sustained rate and burst. */
export const AGENT_REQUESTS_PER_SECOND = 2;
const AGENT_REQUEST_BURST_SECONDS = 10;

/** Per-connection token bucket (v3 H10). */
export class RateBucket {
	private tokens: number;
	private updatedAt: number;
	private readonly capacity: number;
	private readonly refillPerMs: number;

	constructor(
		perSecond: number,
		now = Date.now(),
		burstSeconds = RATE_BURST_SECONDS
	) {
		this.capacity = perSecond * burstSeconds;
		this.refillPerMs = perSecond / 1000;
		this.tokens = this.capacity;
		this.updatedAt = now;
	}

	private refill(now: number): void {
		const elapsed = Math.max(0, now - this.updatedAt);
		this.tokens = Math.min(
			this.capacity,
			this.tokens + elapsed * this.refillPerMs
		);
		this.updatedAt = now;
	}

	/** Take `cost` tokens; false (nothing taken) when not enough are left. */
	take(cost: number, now = Date.now()): boolean {
		this.refill(now);
		if (this.tokens < cost) {
			return false;
		}
		this.tokens -= cost;
		return true;
	}

	/** Take up to `cost` tokens without ever refusing (exempt frames). */
	drain(cost: number, now = Date.now()): void {
		this.refill(now);
		this.tokens = Math.max(0, this.tokens - cost);
	}
}

interface FlushAllowance {
	bytes: number;
	frames: number;
	until: number;
}

/** Spend the reconnect allowance on a frame; false once it is used up or expired. */
function spendFlushAllowance(
	flush: FlushAllowance,
	bytes: number,
	now: number
): boolean {
	if (now > flush.until || flush.frames < 1 || flush.bytes < bytes) {
		return false;
	}
	flush.frames -= 1;
	flush.bytes -= bytes;
	return true;
}

interface ViolationWindow {
	dropped: number;
	oversized: number;
	startedAt: number;
}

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
	/** Remote address of the tunnel (trusted X-Forwarded-For only from loopback). */
	remoteIp?: string | null;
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
	/** Byte bucket (v3 H10); `rpc_result` frames answering a call are exempt. */
	readonly bytes: RateBucket;
	readonly connectedAt: number;
	/** Tail of the per-connection event chain: events are applied in arrival order. */
	eventChain: Promise<void>;
	/** Offline-buffer flush allowance after connecting (v3 H10). */
	flush: FlushAllowance;
	lastMessageAt: number;
	/** Frame bucket (v3 H10). */
	readonly messages: RateBucket;
	readonly meta: ConnectionMeta;
	missedBeats: number;
	/** Bytes of `pendingEvents` (capped at MAX_PENDING_EVENT_BYTES). */
	pendingBytes: number;
	/** Events received before `welcome`, replayed once the connection is ready. */
	pendingEvents: { bytes: number; event: AgentEvent }[];
	/** v4: agent `request` frames being answered. */
	pendingRequests: number;
	/** True once `welcome` has been sent; RPCs are only allowed afterwards. */
	ready: boolean;
	/** v4: agent `request` bucket. */
	readonly requests: RateBucket;
	readonly rpc: RpcClient;
	readonly serverId: string;
	readonly socket: AgentSocket;
	violations: ViolationWindow;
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
	/**
	 * v4: answer an agent `request` (params already validated). Throw an
	 * `RpcError` to answer `ok: false` with its code.
	 */
	onRequest?: (
		serverId: string,
		method: AgentRequestMethod,
		params: unknown,
		meta: ConnectionMeta
	) => Promise<unknown>;
	/** The tunnel was closed for sustained protocol / rate violations (v3 H10). */
	onViolation?: (serverId: string, reason: string) => Promise<void> | void;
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

	/**
	 * A welcomed tunnel that answered the last heartbeat (v3 H10: a
	 * replacement from an unbound IP is refused while one exists).
	 */
	hasHealthyConnection(serverId: string): boolean {
		const conn = this.connections.get(serverId);
		return conn?.ready === true && conn.missedBeats <= HEALTHY_MAX_MISSED_BEATS;
	}

	/** Features of the connected agent (empty when offline). */
	featuresOf(serverId: string): AgentFeature[] {
		const conn = this.connections.get(serverId);
		return conn?.ready === true ? [...(conn.meta.features ?? [])] : [];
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
			bytes: new RateBucket(AGENT_RATE_LIMIT_BYTES_PER_SECOND, now),
			connectedAt: now,
			eventChain: Promise.resolve(),
			flush: {
				bytes: FLUSH_ALLOWANCE_BYTES,
				frames: FLUSH_ALLOWANCE_FRAMES,
				until: now + FLUSH_WINDOW_MS,
			},
			lastMessageAt: now,
			messages: new RateBucket(AGENT_RATE_LIMIT_MESSAGES_PER_SECOND, now),
			meta,
			missedBeats: 0,
			pendingBytes: 0,
			pendingEvents: [],
			pendingRequests: 0,
			ready: false,
			requests: new RateBucket(
				AGENT_REQUESTS_PER_SECOND,
				now,
				AGENT_REQUEST_BURST_SECONDS
			),
			rpc: new RpcClient(socket),
			serverId,
			socket,
			violations: { dropped: 0, oversized: 0, startedAt: now },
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
		const now = Date.now();
		conn.lastMessageAt = now;
		conn.missedBeats = 0;
		if (this.connections.get(conn.serverId) !== conn) {
			return;
		}
		const bytes = Buffer.byteLength(raw, "utf8");
		if (bytes > AGENT_MAX_RPC_RESULT_BYTES) {
			// Never parsed: fail the call it answers (if any), keep the tunnel.
			if (!this.failOversizedResult(conn, raw)) {
				this.violation(conn, "oversized frame", true);
			}
			return;
		}
		const pendingResultId = this.pendingResultId(conn, raw);
		if (pendingResultId) {
			// Replies to our own calls are never dropped nor charged bytes.
			conn.messages.drain(1, now);
		} else if (
			!(
				spendFlushAllowance(conn.flush, bytes, now) ||
				(conn.messages.take(1, now) && conn.bytes.take(bytes, now))
			)
		) {
			this.violation(conn, "rate limit exceeded", false);
			return;
		}
		if (bytes > AGENT_MAX_PAYLOAD_BYTES && !pendingResultId) {
			this.violation(conn, "oversized frame", true);
			return;
		}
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
			case "request":
				await this.onAgentRequest(conn, message);
				return;
			case "event":
				if (!conn.ready) {
					this.bufferEvent(conn, message.payload, bytes);
					return;
				}
				await this.enqueueEvent(conn, message.payload);
				return;
			default:
				return;
		}
	}

	/**
	 * v4: answer an agent -> control request (`agent-requests`). Unknown
	 * methods get `unsupported`; requests before `welcome`, beyond
	 * AGENT_MAX_PENDING_REQUESTS or over the per-connection rate get `busy`.
	 */
	private async onAgentRequest(
		conn: AgentConnection,
		message: Extract<AgentToControlMessage, { type: "request" }>
	): Promise<void> {
		const reply = (
			frame:
				| { ok: true; result: unknown }
				| { error: { code: RpcErrorCode; message: string }; ok: false }
		) => {
			try {
				conn.socket.send(
					JSON.stringify({ id: message.id, type: "response", ...frame })
				);
			} catch {
				// Socket closing; the agent times the request out.
			}
		};
		const fail = (code: RpcErrorCode, text: string) =>
			reply({ error: { code, message: text }, ok: false });
		if (!(conn.ready && this.hooks.onRequest)) {
			fail("unsupported", "Agent requests are not available");
			return;
		}
		if (!Object.hasOwn(AgentRequestMethods, message.method)) {
			fail("unsupported", `Unknown request method ${message.method}`);
			return;
		}
		const method = message.method as AgentRequestMethod;
		if (
			conn.pendingRequests >= AGENT_MAX_PENDING_REQUESTS ||
			!conn.requests.take(1)
		) {
			fail("busy", "Too many requests");
			return;
		}
		const parsed = AgentRequestMethods[method].params.safeParse(
			message.params ?? {}
		);
		if (!parsed.success) {
			fail("invalid_params", "Invalid request params");
			return;
		}
		conn.pendingRequests += 1;
		try {
			const result = await this.hooks.onRequest(
				conn.serverId,
				method,
				parsed.data,
				conn.meta
			);
			reply({ ok: true, result });
		} catch (error) {
			if (error instanceof RpcError) {
				fail(error.code, error.message);
			} else {
				log.error("agent request failed", {
					error: errorMessage(error),
					method,
					serverId: conn.serverId,
				});
				fail("internal", "Request failed");
			}
		} finally {
			conn.pendingRequests -= 1;
		}
	}

	/**
	 * The agent drains its offline buffer right after hello; keep those events
	 * (bounded by count and bytes, oldest dropped) until the hello is processed.
	 */
	private bufferEvent(
		conn: AgentConnection,
		event: AgentEvent,
		bytes: number
	): void {
		conn.pendingEvents.push({ bytes, event });
		conn.pendingBytes += bytes;
		while (
			conn.pendingEvents.length > MAX_PENDING_EVENTS ||
			conn.pendingBytes > MAX_PENDING_EVENT_BYTES
		) {
			const dropped = conn.pendingEvents.shift();
			conn.pendingBytes -= dropped?.bytes ?? 0;
		}
	}

	/** Id of a frame that looks like an `rpc_result` for a call still waiting. */
	private pendingResultId(conn: AgentConnection, raw: string): string | null {
		if (!raw.endsWith(RPC_RESULT_TAIL)) {
			return null;
		}
		const id = RPC_RESULT_HEAD.exec(raw.slice(0, 160))?.[1];
		return id && conn.rpc.isPending(id) ? id : null;
	}

	/** Fail the pending call an oversized `rpc_result` answers; false when it answers none. */
	private failOversizedResult(conn: AgentConnection, raw: string): boolean {
		const id = this.pendingResultId(conn, raw);
		if (!id) {
			return false;
		}
		conn.messages.drain(1);
		conn.rpc.handleResult({
			error: {
				code: "too_large",
				message: `The agent's reply exceeded ${AGENT_MAX_RPC_RESULT_BYTES / 1024 / 1024} MiB`,
			},
			id,
			ok: false,
		});
		return true;
	}

	/**
	 * Count a dropped frame. Sustained violation (too many dropped or
	 * oversized frames within VIOLATION_WINDOW_MS) closes the tunnel with
	 * CLOSE_PROTOCOL and reports it (the server is marked unreachable).
	 */
	private violation(
		conn: AgentConnection,
		reason: string,
		oversized: boolean
	): void {
		const now = Date.now();
		const window = conn.violations;
		if (now - window.startedAt > VIOLATION_WINDOW_MS) {
			window.startedAt = now;
			window.dropped = 0;
			window.oversized = 0;
		}
		window.dropped += 1;
		if (oversized) {
			window.oversized += 1;
		}
		if (window.dropped === 1) {
			log.warn("dropping agent frames", { reason, serverId: conn.serverId });
		}
		if (
			window.dropped < MAX_DROPPED_FRAMES &&
			window.oversized < MAX_OVERSIZED_FRAMES
		) {
			return;
		}
		const summary = `${reason} (${window.dropped} frames dropped in ${VIOLATION_WINDOW_MS / 1000}s)`;
		log.warn("closing agent tunnel for protocol violations", {
			reason: summary,
			serverId: conn.serverId,
		});
		this.drop(conn, "protocol violation", CLOSE_PROTOCOL);
		Promise.resolve(this.hooks.onViolation?.(conn.serverId, summary)).catch(
			(error) =>
				log.error("violation handler failed", {
					error: errorMessage(error),
					serverId: conn.serverId,
				})
		);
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
		// v4: never call a feature-gated RPC on an agent that lacks it.
		const feature = (
			RPC_METHOD_FEATURES as Partial<Record<RpcMethod, AgentFeature>>
		)[method];
		if (feature && !(conn.meta.features ?? []).includes(feature)) {
			return Promise.reject(new FeatureMissingError(feature));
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
				controlFeatures: [...CONTROL_FEATURES],
				protocolVersion: AGENT_PROTOCOL_VERSION,
				type: "welcome",
			})
		);
		conn.ready = true;
		const pending = conn.pendingEvents.splice(0);
		conn.pendingBytes = 0;
		for (const { event } of pending) {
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
