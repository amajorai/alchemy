/**
 * TCP listeners: one `Bun.listen` per TCP port on `0.0.0.0` (all addresses
 * of the waker, Floating IPs included). The destination address of each
 * connection (`socket.localAddress`) tells which Floating IP — and so which
 * assignment — the client wanted.
 *
 * Limits: at most {@link TCP_MAX_INPUT_BYTES} read per connection, a
 * {@link TCP_IDLE_TIMEOUT_SECONDS}s idle timeout and
 * {@link TCP_MAX_CONNECTIONS_PER_IP} concurrent connections per destination
 * IP.
 */
import type { Socket, TCPSocketListener } from "bun";

import { concatBytes } from "../bytes";
import { createLogger } from "../log";

const log = createLogger("tcp");

export const TCP_IDLE_TIMEOUT_SECONDS = 5;
export const TCP_MAX_CONNECTIONS_PER_IP = 64;
export const TCP_MAX_INPUT_BYTES = 2048;
const IPV4_MAPPED_PREFIX = "::ffff:";

/** What a connection handler wants done after a chunk. */
export interface TcpStep {
	close: boolean;
	replies: Uint8Array[];
}

export interface TcpConnectionHandler {
	onData: (chunk: Uint8Array) => TcpStep;
}

export interface TcpConnectionInfo {
	/** Destination address of the connection (normalized IPv4). */
	localAddress: string;
	/** Logical (catalog) port the connection arrived on. */
	port: number;
	remoteAddress: string;
	remotePort: number;
}

export interface TcpListenerOptions {
	/** Local port to bind for a logical port (tests remap to free ports). */
	bindPort?: (port: number) => number;
	hostname?: string;
	/** Return null to reject (the socket is closed immediately). */
	onConnection: (info: TcpConnectionInfo) => TcpConnectionHandler | null;
	ports: readonly number[];
}

interface ConnectionState {
	countedIp: string | null;
	handler: TcpConnectionHandler | null;
	received: number;
}

export const normalizeAddress = (address: string): string =>
	address.startsWith(IPV4_MAPPED_PREFIX)
		? address.slice(IPV4_MAPPED_PREFIX.length)
		: address;

export class TcpListeners {
	private readonly listeners: TCPSocketListener<ConnectionState>[] = [];
	private readonly perIp = new Map<string, number>();
	private readonly options: TcpListenerOptions;

	constructor(options: TcpListenerOptions) {
		this.options = options;
	}

	/** Bound local port per logical port (after {@link start}). */
	readonly boundPorts = new Map<number, number>();

	get connections(): number {
		let total = 0;
		for (const count of this.perIp.values()) {
			total += count;
		}
		return total;
	}

	start(): void {
		const hostname = this.options.hostname ?? "0.0.0.0";
		for (const port of this.options.ports) {
			const localPort = this.options.bindPort?.(port) ?? port;
			try {
				const listener = Bun.listen<ConnectionState>({
					hostname,
					port: localPort,
					socket: this.handlers(port),
				});
				this.listeners.push(listener);
				this.boundPorts.set(port, listener.port);
				log.debug(`listening on ${hostname}:${listener.port}/tcp`);
			} catch (error) {
				log.error(`could not listen on ${hostname}:${localPort}/tcp`, error);
				throw error;
			}
		}
	}

	stop(): void {
		for (const listener of this.listeners.splice(0)) {
			listener.stop(true);
		}
		this.boundPorts.clear();
		this.perIp.clear();
	}

	private release(state: ConnectionState): void {
		if (state.countedIp === null) {
			return;
		}
		const count = (this.perIp.get(state.countedIp) ?? 1) - 1;
		if (count <= 0) {
			this.perIp.delete(state.countedIp);
		} else {
			this.perIp.set(state.countedIp, count);
		}
		state.countedIp = null;
	}

	private handlers(port: number) {
		const finish = (socket: Socket<ConnectionState>, step: TcpStep) => {
			const reply = concatBytes(step.replies);
			if (step.close) {
				if (reply.length > 0) {
					socket.end(reply);
				} else {
					socket.end();
				}
				return;
			}
			if (reply.length > 0) {
				socket.write(reply);
			}
		};
		return {
			close: (socket: Socket<ConnectionState>) => {
				this.release(socket.data);
			},
			data: (socket: Socket<ConnectionState>, chunk: Uint8Array) => {
				const state = socket.data;
				if (!state.handler) {
					socket.terminate();
					return;
				}
				state.received += chunk.length;
				if (state.received > TCP_MAX_INPUT_BYTES) {
					socket.terminate();
					return;
				}
				socket.timeout(TCP_IDLE_TIMEOUT_SECONDS);
				let step: TcpStep;
				try {
					step = state.handler.onData(chunk);
				} catch (error) {
					log.debug("connection handler failed", error);
					socket.terminate();
					return;
				}
				finish(socket, step);
			},
			error: (socket: Socket<ConnectionState>, error: Error) => {
				log.debug("socket error", error.message);
				this.release(socket.data);
			},
			open: (socket: Socket<ConnectionState>) => {
				socket.data = { countedIp: null, handler: null, received: 0 };
				const localAddress = normalizeAddress(socket.localAddress);
				const count = this.perIp.get(localAddress) ?? 0;
				if (count >= TCP_MAX_CONNECTIONS_PER_IP) {
					socket.terminate();
					return;
				}
				const handler = this.options.onConnection({
					localAddress,
					port,
					remoteAddress: normalizeAddress(socket.remoteAddress),
					remotePort: socket.remotePort,
				});
				if (!handler) {
					socket.terminate();
					return;
				}
				this.perIp.set(localAddress, count + 1);
				socket.data = { countedIp: localAddress, handler, received: 0 };
				socket.timeout(TCP_IDLE_TIMEOUT_SECONDS);
			},
			timeout: (socket: Socket<ConnectionState>) => {
				socket.terminate();
			},
		};
	}
}
