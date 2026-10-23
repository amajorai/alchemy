import type { PlayerCount } from "./minecraft";

/** Source engine A2S_INFO over UDP, with S2C_CHALLENGE handling. */

const HEADER = [0xff, 0xff, 0xff, 0xff];
const A2S_INFO = 0x54;
const S2C_CHALLENGE = 0x41;
const S2A_INFO = 0x49;
const PAYLOAD = new TextEncoder().encode("Source Engine Query\0");

export function buildInfoRequest(challenge?: Uint8Array): Uint8Array {
	const parts = [...HEADER, A2S_INFO, ...PAYLOAD, ...(challenge ?? [])];
	return Uint8Array.from(parts);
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

export type A2sResponse =
	| { challenge: Uint8Array; type: "challenge" }
	| { bots: number; max: number; name: string; players: number; type: "info" };

/** Parse a single-packet A2S response. */
export function parseA2sResponse(buf: Uint8Array): A2sResponse | null {
	if (buf.length < 5 || !HEADER.every((b, i) => buf[i] === b)) {
		return null;
	}
	const [, , , , type] = buf;
	if (type === S2C_CHALLENGE && buf.length >= 9) {
		return { challenge: buf.slice(5, 9), type: "challenge" };
	}
	if (type !== S2A_INFO) {
		return null;
	}
	let offset = 6; // header(4) + type(1) + protocol(1)
	const nameEnd = readCString(buf, offset);
	const name = new TextDecoder().decode(buf.subarray(offset, nameEnd - 1));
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

/** Query player counts (humans = players - bots). Resolves null on failure/timeout. */
export async function queryA2s(
	host: string,
	port: number,
	timeoutMs = 2000
): Promise<PlayerCount | null> {
	let resolveFn: (value: PlayerCount | null) => void = () => undefined;
	const result = new Promise<PlayerCount | null>((resolve) => {
		resolveFn = resolve;
	});
	let challenges = 0;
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
						const parsed = parseA2sResponse(new Uint8Array(data));
						if (!parsed) {
							return;
						}
						if (parsed.type === "challenge") {
							challenges += 1;
							if (challenges > 3) {
								resolveFn(null);
								return;
							}
							udp.send(buildInfoRequest(parsed.challenge), port, host);
							return;
						}
						resolveFn({
							max: parsed.max,
							online: Math.max(0, parsed.players - parsed.bots),
						});
					} catch {
						resolveFn(null);
					}
				},
			},
		});
		socket = sock;
		sock.send(buildInfoRequest(), port, host);
		return await result;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		socket?.close();
	}
}
