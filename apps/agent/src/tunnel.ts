import type {
	AgentEvent,
	AgentRequestMethod,
	AgentRequestParams,
	AgentRequestResult,
	AgentToControlMessage,
	ControlToAgentMessage,
} from "@alchemy/shared/protocol";
import {
	AGENT_MAX_PENDING_REQUESTS,
	AGENT_REQUEST_TIMEOUT_MS,
	AgentRequestMethods,
	ControlToAgentMessageSchema,
	HEARTBEAT_INTERVAL_MS,
	hasControlFeature,
} from "@alchemy/shared/protocol";
import type { z } from "zod";
import { AgentError } from "./errors";
import { createLogger } from "./log";
import { randomId } from "./util";

const log = createLogger("tunnel");

export const MIN_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 30_000;
export const MAX_BUFFERED_EVENTS = 1000;
/** Close and reconnect when nothing was received for this long. */
const DEAD_AFTER_MS = HEARTBEAT_INTERVAL_MS * 4;
/** A connection that lived this long resets the backoff. */
const STABLE_AFTER_MS = 10_000;

type HelloMessage = Extract<AgentToControlMessage, { type: "hello" }>;
type EventFrame = Extract<AgentToControlMessage, { type: "event" }>;
type ResponseFrame = Extract<ControlToAgentMessage, { type: "response" }>;

interface PendingRequest {
	method: AgentRequestMethod;
	reject: (error: AgentError) => void;
	resolve: (result: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** Jittered exponential backoff in [base/2, base], base = min(max, min * 2^attempt). */
export function backoffDelay(attempt: number, random = Math.random): number {
	const base = Math.min(
		MAX_BACKOFF_MS,
		MIN_BACKOFF_MS * 2 ** Math.max(0, attempt)
	);
	return Math.round(base / 2 + (random() * base) / 2);
}

/**
 * Bounded queue of events produced while disconnected. When full, console
 * batches are dropped oldest-first, then the oldest other event. Only the
 * latest stats sample is kept.
 */
export class EventBuffer {
	private readonly capacity: number;
	private items: EventFrame[] = [];

	constructor(capacity = MAX_BUFFERED_EVENTS) {
		this.capacity = capacity;
	}

	get size(): number {
		return this.items.length;
	}

	push(frame: EventFrame): void {
		if (frame.payload.event === "stats") {
			this.items = this.items.filter((f) => f.payload.event !== "stats");
		}
		this.items.push(frame);
		while (this.items.length > this.capacity) {
			const consoleIndex = this.items.findIndex(
				(f) => f.payload.event === "console"
			);
			this.items.splice(consoleIndex === -1 ? 0 : consoleIndex, 1);
		}
	}

	drain(): EventFrame[] {
		const out = this.items;
		this.items = [];
		return out;
	}
}

export interface TunnelOptions {
	buildHello: () => Promise<HelloMessage>;
	/** Called for a malformed rpc frame that still has an id, so it can be answered. */
	onInvalidRpc?: (id: string, message: string) => void;
	/**
	 * Every frame except `response` (answers to {@link Tunnel.request} are
	 * settled by the tunnel itself).
	 */
	onMessage: (message: ControlToAgentMessage) => void;
	/** Agent request timeout (default AGENT_REQUEST_TIMEOUT_MS; tests). */
	requestTimeoutMs?: number;
	serverId: string;
	token: string;
	url: string;
}

/** Outbound WebSocket tunnel to the control plane with reconnect + event buffering. */
export class Tunnel {
	private readonly options: TunnelOptions;
	private readonly buffer = new EventBuffer();
	private ws: WebSocket | null = null;
	private ready = false;
	/**
	 * The control plane drops event frames until it has processed `hello`
	 * and sent `welcome`, so events stay buffered until then.
	 */
	private welcomed = false;
	private stopped = false;
	private attempt = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private watchdog: ReturnType<typeof setInterval> | null = null;
	private lastReceived = 0;
	private openedAt = 0;
	private connectedOnce = false;
	/** `welcome.controlFeatures` of the current connection (v4). */
	private controlFeatures: readonly string[] = [];
	private readonly pending = new Map<string, PendingRequest>();

	constructor(options: TunnelOptions) {
		this.options = options;
	}

	get connected(): boolean {
		return this.ready;
	}

	start(): void {
		this.stopped = false;
		this.connect();
		this.watchdog = setInterval(() => {
			if (this.ready && Date.now() - this.lastReceived > DEAD_AFTER_MS) {
				log.warn("no traffic from control plane; reconnecting");
				this.ws?.close(4000, "heartbeat timeout");
				this.handleClose();
			}
		}, HEARTBEAT_INTERVAL_MS);
	}

	/** Close the tunnel and stop reconnecting. */
	stop(): void {
		this.stopped = true;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
		}
		if (this.watchdog) {
			clearInterval(this.watchdog);
		}
		this.ready = false;
		this.welcomed = false;
		this.resetRequests("The agent is shutting down");
		try {
			this.ws?.close(1000, "agent shutting down");
		} catch {
			// ignore
		}
		this.ws = null;
	}

	/**
	 * Called on `welcome`: reset the reconnect backoff and flush the events
	 * buffered while disconnected or during the handshake.
	 */
	markHealthy(): void {
		this.attempt = 0;
		this.welcomed = true;
		for (const frame of this.buffer.drain()) {
			if (!this.send(frame)) {
				this.buffer.push(frame);
			}
		}
	}

	/**
	 * Whether {@link request} can be used: the control plane of the current
	 * connection welcomed us and listed "agent-requests" (v4). An old control
	 * plane closes the tunnel on an unknown frame type, so nothing is sent
	 * to it.
	 */
	get supportsRequests(): boolean {
		return (
			this.welcomed && hasControlFeature(this.controlFeatures, "agent-requests")
		);
	}

	/** Requests waiting for a `response`. */
	get pendingRequests(): number {
		return this.pending.size;
	}

	/**
	 * Agent -> control-plane request (v4, {@link AgentRequestMethods}). Rejects
	 * with `unsupported` when the control plane does not take requests,
	 * `agent_offline` when the tunnel is down or drops before the answer,
	 * `busy` at AGENT_MAX_PENDING_REQUESTS in flight, `timeout` after
	 * AGENT_REQUEST_TIMEOUT_MS, and the control plane's error otherwise.
	 */
	request<M extends AgentRequestMethod>(
		method: M,
		params: AgentRequestParams<M>
	): Promise<AgentRequestResult<M>> {
		if (!this.welcomed) {
			return Promise.reject(
				new AgentError("agent_offline", "Not connected to the control plane")
			);
		}
		if (!this.supportsRequests) {
			return Promise.reject(
				new AgentError(
					"unsupported",
					"The control plane does not accept agent requests"
				)
			);
		}
		if (this.pending.size >= AGENT_MAX_PENDING_REQUESTS) {
			return Promise.reject(
				new AgentError("busy", "Too many requests to the control plane")
			);
		}
		const id = `req_${randomId(12)}`;
		return new Promise<AgentRequestResult<M>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(
					new AgentError("timeout", `Control plane did not answer ${method}`)
				);
			}, this.options.requestTimeoutMs ?? AGENT_REQUEST_TIMEOUT_MS);
			this.pending.set(id, {
				method,
				reject,
				resolve: resolve as (result: unknown) => void,
				timer,
			});
			if (!this.send({ id, method, params, type: "request" })) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(
					new AgentError("agent_offline", "Not connected to the control plane")
				);
			}
		});
	}

	private settle(frame: ResponseFrame): void {
		const entry = this.pending.get(frame.id);
		if (!entry) {
			log.debug("response for an unknown request", { id: frame.id });
			return;
		}
		this.pending.delete(frame.id);
		clearTimeout(entry.timer);
		if (!frame.ok) {
			entry.reject(
				new AgentError(
					frame.error?.code ?? "internal",
					frame.error?.message ?? `${entry.method} failed`
				)
			);
			return;
		}
		const schema = AgentRequestMethods[entry.method].result as z.ZodType;
		const parsed = schema.safeParse(frame.result);
		if (parsed.success) {
			entry.resolve(parsed.data);
		} else {
			entry.reject(
				new AgentError("internal", `Malformed ${entry.method} response`)
			);
		}
	}

	/** Fail every pending request and forget the control features (disconnect). */
	private resetRequests(message: string): void {
		this.controlFeatures = [];
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			this.pending.delete(id);
			entry.reject(new AgentError("agent_offline", message));
		}
	}

	/** Send a frame now if connected (rpc results / pongs are dropped otherwise). */
	send(message: AgentToControlMessage): boolean {
		if (!(this.ready && this.ws) || this.ws.readyState !== WebSocket.OPEN) {
			return false;
		}
		try {
			this.ws.send(JSON.stringify(message));
			return true;
		} catch (error) {
			log.warn("send failed", error);
			return false;
		}
	}

	/** Send an event, buffering it until the control plane has welcomed us. */
	sendEvent(payload: AgentEvent): void {
		const frame: EventFrame = { payload, ts: Date.now(), type: "event" };
		if (!(this.welcomed && this.send(frame))) {
			this.buffer.push(frame);
		}
	}

	private connect(): void {
		if (this.stopped) {
			return;
		}
		let ws: WebSocket;
		try {
			ws = new WebSocket(this.options.url, {
				headers: {
					Authorization: `Bearer ${this.options.token}`,
					"X-Server-Id": this.options.serverId,
				},
			});
		} catch (error) {
			log.warn("failed to create websocket", error);
			this.scheduleReconnect();
			return;
		}
		this.ws = ws;
		ws.addEventListener("open", () => {
			if (this.ws !== ws) {
				return;
			}
			this.openedAt = Date.now();
			this.lastReceived = Date.now();
			log.info(this.connectedOnce ? "tunnel reconnected" : "tunnel connected");
			this.connectedOnce = true;
			this.onOpen(ws).catch((error) => {
				log.warn("handshake failed", error);
				ws.close(4001, "handshake failed");
			});
		});
		ws.addEventListener("message", (event) => {
			if (this.ws !== ws) {
				return;
			}
			this.lastReceived = Date.now();
			this.onFrame(event.data);
		});
		ws.addEventListener("close", (event) => {
			if (this.ws !== ws) {
				return;
			}
			log.info("tunnel closed", { code: event.code, reason: event.reason });
			this.handleClose();
		});
		ws.addEventListener("error", () => {
			// "close" always follows; nothing to do here.
		});
	}

	private async onOpen(ws: WebSocket): Promise<void> {
		const hello = await this.options.buildHello();
		if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
			return;
		}
		ws.send(JSON.stringify(hello));
		// Rpc results and pongs may flow now; events wait for `welcome`.
		this.ready = true;
	}

	private handleClose(): void {
		const lived = this.openedAt ? Date.now() - this.openedAt : 0;
		this.ready = false;
		this.welcomed = false;
		this.resetRequests("The tunnel to the control plane closed");
		this.ws = null;
		this.openedAt = 0;
		if (lived >= STABLE_AFTER_MS) {
			this.attempt = 0;
		}
		this.scheduleReconnect();
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer) {
			return;
		}
		const delay = backoffDelay(this.attempt);
		this.attempt += 1;
		log.debug("reconnecting", { delayMs: delay });
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.connect();
		}, delay);
	}

	private onFrame(data: unknown): void {
		let raw: unknown;
		try {
			const text =
				typeof data === "string"
					? data
					: new TextDecoder().decode(data as ArrayBuffer);
			raw = JSON.parse(text);
		} catch {
			log.warn("ignoring non-JSON frame");
			return;
		}
		const parsed = ControlToAgentMessageSchema.safeParse(raw);
		if (!parsed.success) {
			const candidate = raw as { id?: unknown; type?: unknown } | null;
			if (
				candidate &&
				candidate.type === "rpc" &&
				typeof candidate.id === "string"
			) {
				this.options.onInvalidRpc?.(candidate.id, "Malformed rpc frame");
			} else {
				log.warn("ignoring invalid frame");
			}
			return;
		}
		if (parsed.data.type === "response") {
			this.settle(parsed.data);
			return;
		}
		if (parsed.data.type === "welcome") {
			this.controlFeatures = parsed.data.controlFeatures ?? [];
		}
		try {
			this.options.onMessage(parsed.data);
		} catch (error) {
			log.error("message handler threw", error);
		}
	}
}
