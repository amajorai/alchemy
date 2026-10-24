/**
 * Player-side status probes for the catalog games, used by the launch
 * smoke test (scripts/launch-smoke.ts): what a game client's server list
 * sees, both from the real game server and from the waker that answers for
 * a hibernated one. Packet builders/parsers are the waker's own
 * (apps/waker/src/protocols), so both sides agree on the wire format.
 *
 *   minecraft (Java)  Server List Ping over TCP (handshake → status)
 *   a2s (TF2, CS2)    A2S_INFO over UDP, answering an S2C_CHALLENGE
 *   none (Bedrock)    RakNet unconnected ping over UDP
 */

import { connect, udpSocket } from "bun";
import {
	buildHandshake,
	javaPacket,
	parseJavaPacket,
	readJavaString,
} from "../apps/waker/src/protocols/minecraft-java";
import {
	buildUnconnectedPing,
	parsePong,
} from "../apps/waker/src/protocols/raknet";
import {
	buildInfoRequest,
	parseChallengeReply,
	parseInfoReply,
} from "../apps/waker/src/protocols/source";

import type { GameDefinition } from "../packages/shared/src/games";
import { WAKER_TEXT } from "../packages/shared/src/waker";

export const PROBE_TIMEOUT_MS = 5000;
const JAVA_STATUS_STATE = 1;
const MAX_JAVA_RESPONSE_BYTES = 1_048_576;
const CLIENT_GUID = 0x41_6c_63_68_65_6d_79n;

export interface ProbeResult {
	/** Server name / MOTD as a client lists it. */
	name: string;
	/** The waker answered (a hibernated server), not the game. */
	sleeping: boolean;
}

export interface ProbeTarget {
	host: string;
	port: number;
	timeoutMs?: number;
}

const withTimeout = <T>(
	promise: Promise<T>,
	timeoutMs: number,
	what: string
): Promise<T> =>
	new Promise<T>((resolvePromise, rejectPromise) => {
		const timer = setTimeout(
			() => rejectPromise(new Error(`${what}: no answer in ${timeoutMs} ms`)),
			timeoutMs
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolvePromise(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				rejectPromise(error);
			}
		);
	});

/** Flatten a Minecraft chat component (string or `{ text, extra }`). */
export function chatText(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(chatText).join("");
	}
	if (value && typeof value === "object") {
		const { extra, text } = value as { extra?: unknown; text?: unknown };
		return `${typeof text === "string" ? text : ""}${extra === undefined ? "" : chatText(extra)}`;
	}
	return "";
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
};

/** Minecraft Java Server List Ping. */
export function probeMinecraftJava(target: ProbeTarget): Promise<ProbeResult> {
	const timeoutMs = target.timeoutMs ?? PROBE_TIMEOUT_MS;
	const exchange = new Promise<ProbeResult>((resolveProbe, rejectProbe) => {
		let buffer: Uint8Array = new Uint8Array(0);
		connect({
			hostname: target.host,
			port: target.port,
			socket: {
				close() {
					rejectProbe(new Error("connection closed before the status reply"));
				},
				connectError(_socket, error) {
					rejectProbe(error);
				},
				data(socket, chunk) {
					buffer = concat(buffer, new Uint8Array(chunk));
					if (buffer.length > MAX_JAVA_RESPONSE_BYTES) {
						socket.end();
						rejectProbe(new Error("status reply too large"));
						return;
					}
					const packet = parseJavaPacket(buffer);
					if (!packet) {
						return;
					}
					socket.end();
					try {
						const status = JSON.parse(readJavaString(packet.payload)) as {
							description?: unknown;
						};
						const name = chatText(status.description);
						resolveProbe({
							name,
							sleeping: name.includes(WAKER_TEXT.javaMotd),
						});
					} catch (error) {
						rejectProbe(error);
					}
				},
				error(_socket, error) {
					rejectProbe(error);
				},
				open(socket) {
					socket.write(
						concat(
							buildHandshake(target.host, target.port, JAVA_STATUS_STATE),
							javaPacket(0x00, new Uint8Array(0))
						)
					);
				},
			},
		}).catch(rejectProbe);
	});
	return withTimeout(
		exchange,
		timeoutMs,
		`Minecraft ping ${target.host}:${target.port}`
	);
}

/** Send datagrams and resolve with the first reply `accept` maps to a value. */
async function udpExchange<T>(
	target: ProbeTarget,
	first: Uint8Array,
	onReply: (
		data: Uint8Array,
		send: (payload: Uint8Array) => void
	) => T | undefined
): Promise<T> {
	const timeoutMs = target.timeoutMs ?? PROBE_TIMEOUT_MS;
	let settle: ((value: T) => void) | undefined;
	let fail: ((error: unknown) => void) | undefined;
	const result = new Promise<T>((resolveReply, rejectReply) => {
		settle = resolveReply;
		fail = rejectReply;
	});
	const socket = await udpSocket({
		socket: {
			data(sock, data) {
				try {
					const value = onReply(new Uint8Array(data), (payload) => {
						sock.send(payload, target.port, target.host);
					});
					if (value !== undefined) {
						settle?.(value);
					}
				} catch (error) {
					fail?.(error);
				}
			},
		},
	});
	try {
		socket.send(first, target.port, target.host);
		return await withTimeout(
			result,
			timeoutMs,
			`UDP probe ${target.host}:${target.port}`
		);
	} finally {
		socket.close();
	}
}

/** A2S_INFO (TF2, CS2), answering a challenge when the server sends one. */
export function probeSourceA2s(target: ProbeTarget): Promise<ProbeResult> {
	return udpExchange(target, buildInfoRequest(), (data, send) => {
		const challenge = parseChallengeReply(data);
		if (challenge !== null) {
			send(buildInfoRequest(challenge));
			return;
		}
		const info = parseInfoReply(data);
		if (!info) {
			return;
		}
		return {
			name: info.name,
			sleeping: info.name.startsWith(WAKER_TEXT.sourceNamePrefix),
		};
	});
}

/** RakNet unconnected ping (Minecraft Bedrock). */
export function probeBedrock(target: ProbeTarget): Promise<ProbeResult> {
	const time = BigInt(Date.now());
	return udpExchange(
		target,
		buildUnconnectedPing(time, CLIENT_GUID),
		(data) => {
			const pong = parsePong(data);
			if (!pong) {
				return;
			}
			// MCPE;<line 1>;<protocol>;<version>;…;<line 2>;…
			const [, line1 = "", , , , , , line2 = ""] = pong.motd.split(";");
			const name = line2 ? `${line1} / ${line2}` : line1;
			return {
				name,
				sleeping: pong.motd.includes(WAKER_TEXT.bedrockMotd),
			};
		}
	);
}

/** The probe for a game's query protocol. */
export function probeGame(
	game: GameDefinition,
	target: ProbeTarget
): Promise<ProbeResult> {
	switch (game.query) {
		case "minecraft":
			return probeMinecraftJava(target);
		case "a2s":
			return probeSourceA2s(target);
		default:
			return probeBedrock(target);
	}
}

/** The port players connect to: the game's first public port. */
export function gamePort(game: GameDefinition): number {
	const port = game.ports.find((candidate) => candidate.public);
	if (!port) {
		throw new Error(`${game.id} has no public port`);
	}
	return port.port;
}
