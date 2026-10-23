import type {
	AgentEvent,
	AgentToControlMessage,
	ControlToAgentMessage,
} from "@alchemy/shared/protocol";
import {
	ControlToAgentMessageSchema,
	HEARTBEAT_INTERVAL_MS,
} from "@alchemy/shared/protocol";
import { createLogger } from "./log";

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
	onMessage: (message: ControlToAgentMessage) => void;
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
		try {
			this.options.onMessage(parsed.data);
		} catch (error) {
			log.error("message handler threw", error);
		}
	}
}
