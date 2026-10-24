/**
 * Minecraft Java Edition, the part of the protocol a sleeping server needs:
 * Server List Ping (status + ping/pong), the legacy (pre-1.7) 0xFE ping, and
 * the login-state Disconnect. Every packet is
 * `VarInt length | VarInt packetId | payload`; strings are
 * `VarInt byteLength + UTF-8`.
 *
 * {@link MinecraftJavaSession} is a pure state machine: feed it the bytes a
 * TCP client sent and it returns the bytes to answer with, whether to close
 * and whether the client tried to join (→ wake).
 */
import type { WakeDisabledReason } from "@alchemy/shared/waker";
import { WAKER_TEXT } from "@alchemy/shared/waker";

import { ByteWriter, concatBytes, fromUtf8, utf8 } from "../bytes";
import { ASLEEP_MOTD, disabledText } from "../texts";

/** Read at most this many bytes from one connection before giving up. */
export const JAVA_MAX_INPUT_BYTES = 2048;
/**
 * Text sent to a joining player of a `disabled` server when the control
 * plane gave no reason (pre-v4 control planes).
 */
export const JAVA_DISABLED_TEXT =
	"This server is asleep. Ask the owner to start it.";

const LEGACY_PING = 0xfe;
const LEGACY_KICK = 0xff;
const LEGACY_PROTOCOL = 127;
const NEXT_STATE_STATUS = 1;
const NEXT_STATE_LOGIN = 2;
const NEXT_STATE_TRANSFER = 3;
const MAX_SERVER_ADDRESS_BYTES = 1024;
const MAX_USERNAME_BYTES = 64;
const USERNAME = /^[A-Za-z0-9_]{1,16}$/;
const MAX_VARINT_BYTES = 5;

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

export class ProtocolError extends Error {}

/** Decode a VarInt at `offset`; returns null when more bytes are needed. */
export function decodeVarInt(
	buf: Uint8Array,
	offset: number
): { size: number; value: number } | null {
	let value = 0;
	for (let i = 0; i < MAX_VARINT_BYTES; i += 1) {
		const byte = buf[offset + i];
		if (byte === undefined) {
			return null;
		}
		value |= (byte & 0x7f) << (7 * i);
		if ((byte & 0x80) === 0) {
			return { size: i + 1, value: value | 0 };
		}
	}
	throw new ProtocolError("VarInt too long");
}

export function mcString(text: string): Uint8Array {
	const bytes = utf8(text);
	return concatBytes([encodeVarInt(bytes.length), bytes]);
}

/** Frame one packet: `VarInt length | VarInt id | payload`. */
export function javaPacket(id: number, payload: Uint8Array): Uint8Array {
	const body = concatBytes([encodeVarInt(id), payload]);
	return concatBytes([encodeVarInt(body.length), body]);
}

function readString(
	payload: Uint8Array,
	offset: number,
	maxBytes: number
): { next: number; value: string } {
	const length = decodeVarInt(payload, offset);
	if (!length || length.value < 0 || length.value > maxBytes) {
		throw new ProtocolError("bad string length");
	}
	const start = offset + length.size;
	const end = start + length.value;
	if (end > payload.length) {
		throw new ProtocolError("truncated string");
	}
	return { next: end, value: fromUtf8(payload.subarray(start, end)) };
}

export interface JavaServerInfo {
	/** v4: why a `disabled` server will not wake (picks the texts). */
	disabledReason?: WakeDisabledReason;
	maxPlayers: number;
	state: "hibernated" | "waking" | "disabled";
}

/**
 * Server List Ping description. A server that wakes on join says so; a
 * `disabled` one with a reason shows the reason as its second line
 * instead of the misleading "join to wake".
 */
export function javaMotdText(info: JavaServerInfo): string {
	if (info.state === "disabled" && info.disabledReason) {
		return `${ASLEEP_MOTD}\n${disabledText(info.disabledReason)}`;
	}
	return WAKER_TEXT.javaMotd;
}

/** Server List Ping status JSON for a sleeping server. */
export function javaStatusJson(info: JavaServerInfo): string {
	return JSON.stringify({
		description: { text: javaMotdText(info) },
		enforcesSecureChat: false,
		players: { max: info.maxPlayers, online: 0, sample: [] },
		version: { name: WAKER_TEXT.javaVersionName, protocol: -1 },
	});
}

/** Login-state Disconnect reason for a joining player. */
export function javaDisconnectText(
	state: JavaServerInfo["state"],
	disabledReason?: WakeDisabledReason
): string {
	if (state !== "disabled") {
		return WAKER_TEXT.javaDisconnect;
	}
	return disabledReason ? disabledText(disabledReason) : JAVA_DISABLED_TEXT;
}

/**
 * Legacy (1.4–1.6) ping answer: `0xFF`, UShort BE UTF-16 code-unit count,
 * then UTF-16BE `§1\0<protocol>\0<version>\0<motd>\0<online>\0<max>`.
 */
export function legacyPingReply(info: JavaServerInfo): Uint8Array {
	const text = [
		"§1",
		String(LEGACY_PROTOCOL),
		WAKER_TEXT.javaVersionName,
		// The legacy MOTD is one line.
		javaMotdText(info).replaceAll("\n", " - "),
		"0",
		String(info.maxPlayers),
	].join("\0");
	const writer = new ByteWriter().u8(LEGACY_KICK).u16be(text.length);
	for (let i = 0; i < text.length; i += 1) {
		writer.u16be(text.charCodeAt(i));
	}
	return writer.finish();
}

export interface JavaStep {
	/** Close the connection after writing `replies`. */
	close: boolean;
	replies: Uint8Array[];
	/** Set when the client sent Login Start (or a transfer handshake + Login Start). */
	wake?: { username?: string };
}

type SessionState = "handshake" | "status" | "login" | "done";

export class MinecraftJavaSession {
	private buffer: Uint8Array = new Uint8Array(0);
	private received = 0;
	private state: SessionState = "handshake";
	private readonly info: JavaServerInfo;

	constructor(info: JavaServerInfo) {
		this.info = info;
	}

	get finished(): boolean {
		return this.state === "done";
	}

	/** Feed received bytes; never throws (protocol errors close the connection). */
	push(chunk: Uint8Array): JavaStep {
		if (this.state === "done") {
			return { close: true, replies: [] };
		}
		this.received += chunk.length;
		if (this.received > JAVA_MAX_INPUT_BYTES) {
			this.state = "done";
			return { close: true, replies: [] };
		}
		this.buffer = concatBytes([this.buffer, chunk]);
		try {
			return this.drain();
		} catch {
			this.state = "done";
			return { close: true, replies: [] };
		}
	}

	private drain(): JavaStep {
		const step: JavaStep = { close: false, replies: [] };
		if (this.state === "handshake" && this.buffer[0] === LEGACY_PING) {
			this.state = "done";
			step.replies.push(legacyPingReply(this.info));
			step.close = true;
			return step;
		}
		for (;;) {
			const length = decodeVarInt(this.buffer, 0);
			if (!length) {
				return step;
			}
			if (length.value < 1 || length.value > JAVA_MAX_INPUT_BYTES) {
				throw new ProtocolError("bad packet length");
			}
			const end = length.size + length.value;
			if (this.buffer.length < end) {
				return step;
			}
			const body = this.buffer.subarray(length.size, end);
			this.buffer = this.buffer.slice(end);
			this.handlePacket(body, step);
			if (step.close) {
				this.state = "done";
				return step;
			}
		}
	}

	private handlePacket(body: Uint8Array, step: JavaStep): void {
		const id = decodeVarInt(body, 0);
		if (!id) {
			throw new ProtocolError("missing packet id");
		}
		const payload = body.subarray(id.size);
		switch (this.state) {
			case "handshake":
				this.handleHandshake(id.value, payload);
				return;
			case "status":
				this.handleStatus(id.value, payload, step);
				return;
			case "login":
				this.handleLogin(id.value, payload, step);
				return;
			default:
				step.close = true;
		}
	}

	private handleHandshake(id: number, payload: Uint8Array): void {
		if (id !== 0x00) {
			throw new ProtocolError("expected handshake");
		}
		const protocol = decodeVarInt(payload, 0);
		if (!protocol) {
			throw new ProtocolError("truncated handshake");
		}
		const address = readString(
			payload,
			protocol.size,
			MAX_SERVER_ADDRESS_BYTES
		);
		// UShort BE port, then the next state.
		const nextState = decodeVarInt(payload, address.next + 2);
		if (!nextState) {
			throw new ProtocolError("truncated handshake");
		}
		if (nextState.value === NEXT_STATE_STATUS) {
			this.state = "status";
		} else if (
			nextState.value === NEXT_STATE_LOGIN ||
			nextState.value === NEXT_STATE_TRANSFER
		) {
			this.state = "login";
		} else {
			throw new ProtocolError("unknown next state");
		}
	}

	private handleStatus(id: number, payload: Uint8Array, step: JavaStep): void {
		if (id === 0x00) {
			step.replies.push(javaPacket(0x00, mcString(javaStatusJson(this.info))));
			return;
		}
		if (id === 0x01 && payload.length >= 8) {
			step.replies.push(javaPacket(0x01, payload.subarray(0, 8)));
			step.close = true;
			return;
		}
		throw new ProtocolError("unexpected status packet");
	}

	private handleLogin(id: number, payload: Uint8Array, step: JavaStep): void {
		if (id !== 0x00) {
			throw new ProtocolError("expected login start");
		}
		let username: string | undefined;
		try {
			const name = readString(payload, 0, MAX_USERNAME_BYTES).value;
			username = USERNAME.test(name) ? name : undefined;
		} catch {
			username = undefined;
		}
		const reason = JSON.stringify({
			text: javaDisconnectText(this.info.state, this.info.disabledReason),
		});
		step.replies.push(javaPacket(0x00, mcString(reason)));
		step.close = true;
		step.wake = username ? { username } : {};
	}
}

// ---------------------------------------------------------------------------
// client-side builders (tests and the dev tool)
// ---------------------------------------------------------------------------

export function buildHandshake(
	host: string,
	port: number,
	nextState: number,
	protocol = 767
): Uint8Array {
	const portBytes = new ByteWriter().u16be(port).finish();
	return javaPacket(
		0x00,
		concatBytes([
			encodeVarInt(protocol),
			mcString(host),
			portBytes,
			encodeVarInt(nextState),
		])
	);
}

export function buildLoginStart(username: string): Uint8Array {
	// 1.20.2+: name + 16-byte UUID.
	return javaPacket(
		0x00,
		concatBytes([mcString(username), new Uint8Array(16)])
	);
}

/** Parse one framed packet from the start of `buf`; null when incomplete. */
export function parseJavaPacket(
	buf: Uint8Array
): { id: number; payload: Uint8Array; size: number } | null {
	const length = decodeVarInt(buf, 0);
	if (!length || buf.length < length.size + length.value) {
		return null;
	}
	const body = buf.subarray(length.size, length.size + length.value);
	const id = decodeVarInt(body, 0);
	if (!id) {
		return null;
	}
	return {
		id: id.value,
		payload: body.subarray(id.size),
		size: length.size + length.value,
	};
}

/** Read a VarInt-prefixed string from a packet payload. */
export function readJavaString(payload: Uint8Array): string {
	return readString(payload, 0, 1 << 20).value;
}
