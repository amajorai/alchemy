/** Minecraft Java "Server List Ping" (handshake + status request over TCP, VarInt framing). */

export interface PlayerCount {
	max: number;
	online: number;
}

export function encodeVarInt(value: number): Uint8Array {
	const bytes: number[] = [];
	let v = value >>> 0;
	do {
		let byte = v & 0x7f;
		v >>>= 7;
		if (v !== 0) {
			byte |= 0x80;
		}
		bytes.push(byte);
	} while (v !== 0);
	return Uint8Array.from(bytes);
}

/** Decode a VarInt at `offset`; returns null when more bytes are needed. */
export function decodeVarInt(
	buf: Uint8Array,
	offset: number
): { size: number; value: number } | null {
	let value = 0;
	for (let i = 0; i < 5; i += 1) {
		const byte = buf[offset + i];
		if (byte === undefined) {
			return null;
		}
		value |= (byte & 0x7f) << (7 * i);
		if ((byte & 0x80) === 0) {
			return { size: i + 1, value: value | 0 };
		}
	}
	throw new Error("VarInt too long");
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function packet(id: number, payload: Uint8Array): Uint8Array {
	const body = concat([encodeVarInt(id), payload]);
	return concat([encodeVarInt(body.length), body]);
}

function mcString(text: string): Uint8Array {
	const bytes = new TextEncoder().encode(text);
	return concat([encodeVarInt(bytes.length), bytes]);
}

/** Build handshake (next state = status) + status request packets. */
export function buildStatusRequest(host: string, port: number): Uint8Array {
	const portBytes = new Uint8Array([(port >> 8) & 0xff, port & 0xff]);
	const handshake = packet(
		0x00,
		concat([encodeVarInt(-1), mcString(host), portBytes, encodeVarInt(1)])
	);
	return concat([handshake, packet(0x00, new Uint8Array())]);
}

/** Try to parse a full status response packet; null when incomplete. */
export function parseStatusResponse(buf: Uint8Array): unknown | null {
	const length = decodeVarInt(buf, 0);
	if (!length || buf.length < length.size + length.value) {
		return null;
	}
	let offset = length.size;
	const id = decodeVarInt(buf, offset);
	if (!id) {
		return null;
	}
	if (id.value !== 0) {
		throw new Error(`Unexpected packet id ${id.value}`);
	}
	offset += id.size;
	const strLen = decodeVarInt(buf, offset);
	if (!strLen) {
		return null;
	}
	offset += strLen.size;
	const json = new TextDecoder().decode(
		buf.subarray(offset, offset + strLen.value)
	);
	return JSON.parse(json);
}

const MAX_RESPONSE_BYTES = 1024 * 1024;

/** Query player counts. Resolves null on any failure/timeout. */
export function queryMinecraft(
	host: string,
	port: number,
	timeoutMs = 2000
): Promise<PlayerCount | null> {
	return new Promise((resolve) => {
		let settled = false;
		let received: Uint8Array = new Uint8Array();
		let socketRef: { end: () => void } | null = null;
		const finish = (value: PlayerCount | null) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			try {
				socketRef?.end();
			} catch {
				// ignore
			}
			resolve(value);
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		Bun.connect({
			hostname: host,
			port,
			socket: {
				close: () => finish(null),
				connectError: () => finish(null),
				data(_socket, data) {
					received = concat([received, new Uint8Array(data)]);
					if (received.length > MAX_RESPONSE_BYTES) {
						finish(null);
						return;
					}
					try {
						const status = parseStatusResponse(received) as {
							players?: { max?: unknown; online?: unknown };
						} | null;
						if (status === null) {
							return;
						}
						const online = Number(status.players?.online);
						const max = Number(status.players?.max);
						finish(
							Number.isFinite(online) && Number.isFinite(max)
								? { max, online }
								: null
						);
					} catch {
						finish(null);
					}
				},
				error: () => finish(null),
				open(socket) {
					socketRef = socket;
					socket.write(buildStatusRequest(host, port));
				},
			},
		}).catch(() => finish(null));
	});
}
