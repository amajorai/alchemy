import type { PlayerCount } from "./minecraft";

/**
 * Source engine A2S queries over UDP: A2S_INFO and A2S_PLAYER, with
 * S2C_CHALLENGE round trips and multi-packet (`FE FF FF FF`) reassembly.
 */

const HEADER = [0xff, 0xff, 0xff, 0xff];
const SPLIT_HEADER = [0xfe, 0xff, 0xff, 0xff];
const A2S_INFO = 0x54;
const A2S_PLAYER = 0x55;
const S2C_CHALLENGE = 0x41;
const S2A_INFO = 0x49;
const S2A_PLAYER = 0x44;
const PAYLOAD = new TextEncoder().encode("Source Engine Query\0");
const NO_CHALLENGE = Uint8Array.from([0xff, 0xff, 0xff, 0xff]);
const MAX_CHALLENGES = 3;

/** Reassembly limits (docs/v2-spec.md, F3 wire table). */
export const SPLIT_MAX_PARTS = 16;
export const SPLIT_TIMEOUT_MS = 2000;
/** Bit 31 of the split id: the payload is bzip2 compressed (not supported). */
const SPLIT_COMPRESSED = 0x80_00_00_00;
/** Source split header: FE FF FF FF + id(4) + total(1) + number(1) + size(2). */
const SPLIT_HEADER_BYTES = 12;

export function buildInfoRequest(challenge?: Uint8Array): Uint8Array {
	const parts = [...HEADER, A2S_INFO, ...PAYLOAD, ...(challenge ?? [])];
	return Uint8Array.from(parts);
}

export function buildPlayerRequest(challenge?: Uint8Array): Uint8Array {
	return Uint8Array.from([
		...HEADER,
		A2S_PLAYER,
		...(challenge ?? NO_CHALLENGE),
	]);
}

function startsWith(buf: Uint8Array, prefix: readonly number[]): boolean {
	return buf.length >= prefix.length && prefix.every((b, i) => buf[i] === b);
}

function readCString(buf: Uint8Array, offset: number): number {
	let i = offset;
	while (i < buf.length && buf[i] !== 0) {
		i += 1;
	}
	if (i >= buf.length) {
		throw new Error("Unterminated string");
	}
	return i + 1;
}

const decoder = new TextDecoder();

export interface A2sPlayer {
	durationSeconds: number;
	name: string;
	score: number;
}

export type A2sResponse =
	| { challenge: Uint8Array; type: "challenge" }
	| { bots: number; max: number; name: string; players: number; type: "info" }
	| { players: A2sPlayer[]; type: "players" };

function parseInfo(buf: Uint8Array): A2sResponse {
	let offset = 6; // header(4) + type(1) + protocol(1)
	const nameEnd = readCString(buf, offset);
	const name = decoder.decode(buf.subarray(offset, nameEnd - 1));
	offset = readCString(buf, nameEnd); // map
	offset = readCString(buf, offset); // folder
	offset = readCString(buf, offset); // game
	offset += 2; // app id (short)
	const players = buf[offset];
	const max = buf[offset + 1];
	const bots = buf[offset + 2];
	if (players === undefined || max === undefined || bots === undefined) {
		throw new Error("Truncated A2S_INFO");
	}
	return { bots, max, name, players, type: "info" };
}

function parsePlayers(buf: Uint8Array): A2sResponse {
	const [, , , , , count] = buf;
	if (count === undefined) {
		throw new Error("Truncated A2S_PLAYER");
	}
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const players: A2sPlayer[] = [];
	let offset = 6;
	for (let i = 0; i < count && offset < buf.length; i += 1) {
		offset += 1; // index
		const nameEnd = readCString(buf, offset);
		const name = decoder.decode(buf.subarray(offset, nameEnd - 1));
		offset = nameEnd;
		if (offset + 8 > buf.length) {
			throw new Error("Truncated A2S_PLAYER entry");
		}
		const score = view.getInt32(offset, true);
		const duration = view.getFloat32(offset + 4, true);
		offset += 8;
		players.push({
			durationSeconds: Number.isFinite(duration)
				? Math.max(0, Math.round(duration))
				: 0,
			name,
			score,
		});
	}
	return { players, type: "players" };
}

/** Parse a complete (single or reassembled) A2S response. */
export function parseA2sResponse(buf: Uint8Array): A2sResponse | null {
	if (buf.length < 5 || !startsWith(buf, HEADER)) {
		return null;
	}
	const [, , , , type] = buf;
	if (type === S2C_CHALLENGE && buf.length >= 9) {
		return { challenge: buf.slice(5, 9), type: "challenge" };
	}
	if (type === S2A_INFO) {
		return parseInfo(buf);
	}
	if (type === S2A_PLAYER) {
		return parsePlayers(buf);
	}
	return null;
}

interface SplitEntry {
	parts: (Uint8Array | undefined)[];
	startedAt: number;
	total: number;
}

/**
 * Reassembles Source multi-packet replies:
 * `FE FF FF FF | int32 LE id | byte total | byte number | short LE size | payload`.
 * Parts may arrive in any order; the joined payload starts with `FF FF FF FF`.
 */
export class SplitReassembler {
	private readonly entries = new Map<number, SplitEntry>();
	private readonly timeoutMs: number;

	constructor(timeoutMs = SPLIT_TIMEOUT_MS) {
		this.timeoutMs = timeoutMs;
	}

	/**
	 * Feed one datagram. Single packets are returned as-is; split parts return
	 * null until the reply is complete; invalid or compressed splits are
	 * dropped (null).
	 */
	push(datagram: Uint8Array, now = Date.now()): Uint8Array | null {
		if (startsWith(datagram, HEADER)) {
			return datagram;
		}
		if (
			!startsWith(datagram, SPLIT_HEADER) ||
			datagram.length < SPLIT_HEADER_BYTES
		) {
			return null;
		}
		this.expire(now);
		const view = new DataView(
			datagram.buffer,
			datagram.byteOffset,
			datagram.byteLength
		);
		const id = view.getUint32(4, true);
		const total = datagram[8] ?? 0;
		const index = datagram[9] ?? 0;
		if ((id & SPLIT_COMPRESSED) !== 0) {
			return null;
		}
		if (total < 1 || total > SPLIT_MAX_PARTS || index >= total) {
			return null;
		}
		let entry = this.entries.get(id);
		if (!entry || entry.total !== total) {
			entry = {
				parts: new Array(total).fill(undefined),
				startedAt: now,
				total,
			};
			this.entries.set(id, entry);
		}
		entry.parts[index] = datagram.slice(SPLIT_HEADER_BYTES);
		if (entry.parts.some((part) => part === undefined)) {
			return null;
		}
		this.entries.delete(id);
		const parts = entry.parts as Uint8Array[];
		const size = parts.reduce((n, part) => n + part.length, 0);
		const out = new Uint8Array(size);
		let offset = 0;
		for (const part of parts) {
			out.set(part, offset);
			offset += part.length;
		}
		return startsWith(out, HEADER) ? out : null;
	}

	private expire(now: number): void {
		for (const [id, entry] of this.entries) {
			if (now - entry.startedAt > this.timeoutMs) {
				this.entries.delete(id);
			}
		}
	}

	get pending(): number {
		return this.entries.size;
	}
}

type Expected = "info" | "players";

/**
 * Send a request, answer S2C_CHALLENGE by re-sending with the challenge, and
 * resolve with the first response of the expected type (null on timeout or
 * any protocol error).
 */
async function a2sRequest(
	host: string,
	port: number,
	build: (challenge?: Uint8Array) => Uint8Array,
	expected: Expected,
	timeoutMs: number
): Promise<A2sResponse | null> {
	let resolveFn: (value: A2sResponse | null) => void = () => undefined;
	const result = new Promise<A2sResponse | null>((resolve) => {
		resolveFn = resolve;
	});
	let challenges = 0;
	const splits = new SplitReassembler();
	let socket: Bun.udp.Socket<"buffer"> | null = null;
	const timer = setTimeout(() => resolveFn(null), timeoutMs);
	try {
		const sock = await Bun.udpSocket({
			socket: {
				data(udp, data, remotePort) {
					if (remotePort !== port) {
						return;
					}
					try {
						const packet = splits.push(new Uint8Array(data));
						if (!packet) {
							return;
						}
						const parsed = parseA2sResponse(packet);
						if (!parsed) {
							return;
						}
						if (parsed.type === "challenge") {
							challenges += 1;
							if (challenges > MAX_CHALLENGES) {
								resolveFn(null);
								return;
							}
							udp.send(build(parsed.challenge), port, host);
							return;
						}
						if (parsed.type === expected) {
							resolveFn(parsed);
						}
					} catch {
						resolveFn(null);
					}
				},
				// ICMP port unreachable (game not listening yet) surfaces here.
				error() {
					resolveFn(null);
				},
			},
		});
		socket = sock;
		sock.send(build(), port, host);
		return await result;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		socket?.close();
	}
}

export interface A2sInfo {
	bots: number;
	max: number;
	name: string;
	players: number;
}

/** A2S_INFO. Resolves null on failure/timeout. */
export async function queryA2sInfo(
	host: string,
	port: number,
	timeoutMs = 2000
): Promise<A2sInfo | null> {
	const response = await a2sRequest(
		host,
		port,
		buildInfoRequest,
		"info",
		timeoutMs
	);
	if (response?.type !== "info") {
		return null;
	}
	const { bots, max, name, players } = response;
	return { bots, max, name, players };
}

/** Query player counts (humans = players - bots). Resolves null on failure/timeout. */
export async function queryA2s(
	host: string,
	port: number,
	timeoutMs = 2000
): Promise<PlayerCount | null> {
	const info = await queryA2sInfo(host, port, timeoutMs);
	return info
		? { max: info.max, online: Math.max(0, info.players - info.bots) }
		: null;
}

/**
 * A2S_PLAYER with the challenge round trip. Connecting players (empty
 * names) are skipped. Resolves null on failure/timeout.
 */
export async function queryA2sPlayers(
	host: string,
	port: number,
	timeoutMs = 2000
): Promise<A2sPlayer[] | null> {
	const response = await a2sRequest(
		host,
		port,
		buildPlayerRequest,
		"players",
		timeoutMs
	);
	if (response?.type !== "players") {
		return null;
	}
	return response.players.filter((player) => player.name.length > 0);
}
