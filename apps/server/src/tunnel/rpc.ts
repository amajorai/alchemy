import { FILE_SEARCH_RPC_TIMEOUT_MS } from "@alchemy/shared/file-search";
import {
	PREPARE_SHUTDOWN_TIMEOUT_MS,
	type RpcErrorCode,
	type RpcMethod,
	RpcMethods,
	type RpcParams,
	type RpcResult,
} from "@alchemy/shared/protocol";

/** Error raised by tunnel RPCs; `code` maps onto an HTTP status (see lib/errors.ts). */
export class RpcError extends Error {
	readonly code: RpcErrorCode;
	constructor(code: RpcErrorCode, message: string) {
		super(message);
		this.name = "RpcError";
		this.code = code;
	}
}

/** v4: a feature-gated RPC was refused locally (the agent predates it): 409 `agent_outdated`. */
export class FeatureMissingError extends Error {
	readonly feature: string;
	constructor(feature: string) {
		super(`The agent does not support ${feature}`);
		this.name = "FeatureMissingError";
		this.feature = feature;
	}
}

const MINUTE = 60_000;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const LONG_RPC_TIMEOUT_MS = 15 * MINUTE;

/** Per-method default timeouts (everything else: 30s). */
export const RPC_TIMEOUTS: Partial<Record<RpcMethod, number>> = {
	"backup.create": LONG_RPC_TIMEOUT_MS,
	"backup.fetch": 2 * 60 * MINUTE,
	"backup.restore": LONG_RPC_TIMEOUT_MS,
	/** One batch of at most 100 parts (the control plane re-presigns per batch). */
	"backup.upload": 30 * MINUTE,
	"fs.compress": LONG_RPC_TIMEOUT_MS,
	"fs.extract": LONG_RPC_TIMEOUT_MS,
	"fs.pull": LONG_RPC_TIMEOUT_MS,
	/** v7 P7: the agent's walk budget plus transfer slack. */
	"fs.search": FILE_SEARCH_RPC_TIMEOUT_MS,
	"game.reinstall": LONG_RPC_TIMEOUT_MS,
	"host.prepareShutdown": PREPARE_SHUTDOWN_TIMEOUT_MS,
	"power.restart": 2 * MINUTE,
	"power.stop": 2 * MINUTE,
	"world.activate": 2 * MINUTE,
	"world.delete": 5 * MINUTE,
	"world.import": LONG_RPC_TIMEOUT_MS,
	"world.list": 2 * MINUTE,
	"world.reset": 5 * MINUTE,
};

export function rpcTimeoutFor(method: RpcMethod): number {
	return RPC_TIMEOUTS[method] ?? DEFAULT_RPC_TIMEOUT_MS;
}

export interface RpcCallOptions {
	timeoutMs?: number;
}

export interface RpcResultFrame {
	error?: { code: RpcErrorCode; message: string };
	id: string;
	ok: boolean;
	result?: unknown;
}

interface Pending {
	method: RpcMethod;
	reject: (error: Error) => void;
	resolve: (value: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** Minimal send side of a socket. */
export interface FrameSink {
	send: (data: string) => void;
}

/**
 * Request/response correlation over a tunnel socket. Params are validated
 * (and defaulted) with the contract's zod schemas before sending; results
 * are validated before resolving.
 */
export class RpcClient {
	private readonly pending = new Map<string, Pending>();
	private seq = 0;
	private closed: RpcError | null = null;
	private readonly sink: FrameSink;
	private readonly prefix: string;

	constructor(
		sink: FrameSink,
		prefix = Math.random().toString(36).slice(2, 8)
	) {
		this.sink = sink;
		this.prefix = prefix;
	}

	get pendingCount(): number {
		return this.pending.size;
	}

	/** Whether a call with this id is waiting for its result. */
	isPending(id: string): boolean {
		return this.pending.has(id);
	}

	call<M extends RpcMethod>(
		method: M,
		params: RpcParams<M>,
		options: RpcCallOptions = {}
	): Promise<RpcResult<M>> {
		if (this.closed) {
			return Promise.reject(this.closed);
		}
		const spec = RpcMethods[method];
		if (!spec) {
			return Promise.reject(
				new RpcError("unsupported", `Unknown RPC method ${method}`)
			);
		}
		const parsed = spec.params.safeParse(params ?? {});
		if (!parsed.success) {
			const message = parsed.error.issues
				.map((i) => `${i.path.join(".") || "params"}: ${i.message}`)
				.join("; ");
			return Promise.reject(new RpcError("invalid_params", message));
		}
		this.seq += 1;
		const id = `${this.prefix}-${this.seq}`;
		const timeoutMs = options.timeoutMs ?? rpcTimeoutFor(method);
		return new Promise<RpcResult<M>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(
					new RpcError(
						"timeout",
						`Agent did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`
					)
				);
			}, timeoutMs);
			this.pending.set(id, {
				method,
				reject,
				resolve: resolve as (value: unknown) => void,
				timer,
			});
			try {
				this.sink.send(
					JSON.stringify({ id, method, params: parsed.data, type: "rpc" })
				);
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(
					new RpcError(
						"agent_offline",
						`Failed to send to agent: ${error instanceof Error ? error.message : String(error)}`
					)
				);
			}
		});
	}

	/** Feed an `rpc_result` frame; returns false when no call is waiting for it. */
	handleResult(frame: RpcResultFrame): boolean {
		const entry = this.pending.get(frame.id);
		if (!entry) {
			return false;
		}
		this.pending.delete(frame.id);
		clearTimeout(entry.timer);
		if (!frame.ok) {
			entry.reject(
				new RpcError(
					frame.error?.code ?? "internal",
					frame.error?.message ?? "Agent error"
				)
			);
			return true;
		}
		const parsed = RpcMethods[entry.method].result.safeParse(frame.result);
		if (parsed.success) {
			entry.resolve(parsed.data);
		} else {
			entry.reject(
				new RpcError(
					"internal",
					`Agent returned an invalid ${entry.method} result`
				)
			);
		}
		return true;
	}

	/** Reject every in-flight call and refuse new ones. */
	close(error = new RpcError("agent_offline", "Agent disconnected")): void {
		this.closed = error;
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
			this.pending.delete(id);
		}
	}
}
