import type { AgentConnection, TunnelHub } from "../../src/tunnel/hub";

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>;

/** Thrown by a handler to answer `ok: false` with this code. */
export class AgentRpcFailure extends Error {
	readonly code: string;
	constructor(code: string, message = code) {
		super(message);
		this.code = code;
	}
}

/**
 * A scripted agent on the real hub: says hello with `features`, answers
 * RPCs with `handlers` (unknown methods: `unsupported`) and records every
 * frame the control plane sent.
 */
export class FakeAgent {
	readonly frames: Record<string, unknown>[] = [];
	readonly calls: { method: string; params: unknown }[] = [];
	conn: AgentConnection | null = null;
	private readonly hub: TunnelHub;
	private readonly serverId: string;
	readonly handlers: Record<string, RpcHandler>;
	private readonly features: string[];
	private readonly buildId: string | undefined;

	constructor(
		hub: TunnelHub,
		serverId: string,
		options: {
			buildId?: string;
			features?: string[];
			handlers?: Record<string, RpcHandler>;
		} = {}
	) {
		this.hub = hub;
		this.serverId = serverId;
		this.handlers = options.handlers ?? {};
		this.features = options.features ?? [];
		this.buildId = options.buildId;
	}

	async connect(state = "running"): Promise<void> {
		const socket = {
			close: () => undefined,
			send: (data: string) => {
				const frame = JSON.parse(data) as Record<string, unknown>;
				this.frames.push(frame);
				if (frame.type === "rpc") {
					this.answer(frame).catch(() => undefined);
				}
			},
		};
		this.conn = this.hub.attach(this.serverId, socket, {
			usedNextToken: false,
		});
		await this.hub.handleMessage(
			this.conn,
			JSON.stringify({
				agentVersion: "test",
				...(this.buildId ? { buildId: this.buildId } : {}),
				features: this.features,
				hostname: "vm",
				protocolVersion: 1,
				publicIpv4: "1.2.3.4",
				publicIpv6: null,
				serverId: this.serverId,
				state,
				type: "hello",
			})
		);
	}

	/** Send an agent frame (event, request) to the control plane. */
	async send(frame: Record<string, unknown>): Promise<void> {
		if (!this.conn) {
			throw new Error("not connected");
		}
		await this.hub.handleMessage(this.conn, JSON.stringify(frame));
	}

	async event(payload: Record<string, unknown>): Promise<void> {
		await this.send({ payload, ts: Date.now(), type: "event" });
		await this.conn?.eventChain;
	}

	/** Frames of a type sent by the control plane. */
	sentOf(type: string): Record<string, unknown>[] {
		return this.frames.filter((frame) => frame.type === type);
	}

	private async answer(frame: Record<string, unknown>): Promise<void> {
		const method = String(frame.method);
		this.calls.push({ method, params: frame.params });
		const handler = this.handlers[method];
		let reply: Record<string, unknown>;
		if (handler) {
			try {
				reply = { ok: true, result: await handler(frame.params) };
			} catch (error) {
				reply = {
					error: {
						code: error instanceof AgentRpcFailure ? error.code : "internal",
						message: error instanceof Error ? error.message : String(error),
					},
					ok: false,
				};
			}
		} else {
			reply = { error: { code: "unsupported", message: method }, ok: false };
		}
		await this.send({ id: frame.id, ...reply, type: "rpc_result" });
	}
}
