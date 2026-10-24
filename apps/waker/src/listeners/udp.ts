/**
 * UDP sockets, one per (Floating IP × UDP port). Bun cannot report the
 * destination address of a datagram received on a wildcard socket (no
 * IP_PKTINFO), so each Floating IP gets its own bound sockets and the bound
 * address identifies the assignment. Binding to an address that is not on
 * the interface yet needs `net.ipv4.ip_nonlocal_bind=1` (set by the waker's
 * cloud-init); a failed bind is retried on the next reconcile.
 */
import type { udp } from "bun";

import { createLogger } from "../log";

const log = createLogger("udp");

export interface UdpEndpoint {
	/** Local address to bind (the Floating IP; 127.0.0.x in dev). */
	bindAddress: string;
	/** Local port to bind (the catalog port; remapped in tests). */
	bindPort: number;
	/** Assignment IP this endpoint serves. */
	ip: string;
	/** Logical (catalog) port. */
	port: number;
}

export interface Datagram {
	data: Uint8Array;
	endpoint: UdpEndpoint;
	remoteAddress: string;
	remotePort: number;
}

/** Return the reply to send back to the source, if any. */
export type DatagramHandler = (datagram: Datagram) => Uint8Array | undefined;

const keyOf = (endpoint: UdpEndpoint): string =>
	`${endpoint.bindAddress}|${endpoint.bindPort}|${endpoint.ip}|${endpoint.port}`;

interface OpenSocket {
	endpoint: UdpEndpoint;
	socket: udp.Socket<"uint8array">;
}

export class UdpSockets {
	private readonly handler: DatagramHandler;
	private readonly open = new Map<string, OpenSocket>();
	private readonly pending = new Map<string, Promise<void>>();

	constructor(handler: DatagramHandler) {
		this.handler = handler;
	}

	get size(): number {
		return this.open.size;
	}

	/** Bound local port of an endpoint (tests bind port 0). */
	boundPort(ip: string, port: number): number | undefined {
		for (const entry of this.open.values()) {
			if (entry.endpoint.ip === ip && entry.endpoint.port === port) {
				return entry.socket.port;
			}
		}
	}

	/** Open/close sockets so exactly `endpoints` are bound. Returns the endpoints that failed. */
	async reconcile(endpoints: readonly UdpEndpoint[]): Promise<UdpEndpoint[]> {
		const desired = new Map(endpoints.map((e) => [keyOf(e), e] as const));
		for (const [key, entry] of this.open) {
			if (!desired.has(key)) {
				entry.socket.close();
				this.open.delete(key);
				log.debug(
					`closed ${entry.endpoint.bindAddress}:${entry.socket.port}/udp`
				);
			}
		}
		const failed: UdpEndpoint[] = [];
		await Promise.all(
			[...desired].map(async ([key, endpoint]) => {
				if (this.open.has(key)) {
					return;
				}
				const inFlight = this.pending.get(key);
				if (inFlight) {
					await inFlight;
					return;
				}
				const opening = this.bind(key, endpoint).catch((error: unknown) => {
					failed.push(endpoint);
					log.warn(
						`could not bind ${endpoint.bindAddress}:${endpoint.bindPort}/udp`,
						error
					);
				});
				this.pending.set(key, opening);
				try {
					await opening;
				} finally {
					this.pending.delete(key);
				}
			})
		);
		return failed;
	}

	closeAll(): void {
		for (const entry of this.open.values()) {
			entry.socket.close();
		}
		this.open.clear();
	}

	private async bind(key: string, endpoint: UdpEndpoint): Promise<void> {
		const socket = await Bun.udpSocket({
			binaryType: "uint8array",
			hostname: endpoint.bindAddress,
			port: endpoint.bindPort,
			socket: {
				data: (sock, data, remotePort, remoteAddress) => {
					let reply: Uint8Array | undefined;
					try {
						reply = this.handler({
							data,
							endpoint,
							remoteAddress,
							remotePort,
						});
					} catch (error) {
						log.debug("datagram handler failed", error);
						return;
					}
					if (reply && reply.length > 0) {
						sock.send(reply, remotePort, remoteAddress);
					}
				},
				error: (_sock, error) => {
					log.debug(`socket error on ${endpoint.bindAddress}`, error.message);
				},
			},
		});
		this.open.set(key, { endpoint, socket });
		log.debug(`listening on ${endpoint.bindAddress}:${socket.port}/udp`);
	}
}
