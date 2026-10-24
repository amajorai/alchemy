/**
 * Bedrock Edition / RakNet offline messages for a sleeping server
 * (integers big-endian):
 *
 *   0x01 / 0x02 Unconnected Ping: int64 time, MAGIC, int64 clientGuid
 *   0x1C        Unconnected Pong: int64 time, int64 serverGuid, MAGIC, uint16 length + MOTD string
 *   0x05        Open Connection Request 1: MAGIC, byte protocol, zero padding to the MTU
 *
 * A ping is answered with a "sleeping" MOTD; Open Connection Request 1 is
 * the first packet of a join, so it wakes the server (no reply: the client
 * shows "Unable to connect" and the player retries once it is up).
 */
import type { WakeDisabledReason } from "@alchemy/shared/waker";
import { WAKER_TEXT } from "@alchemy/shared/waker";

import { ByteReader, ByteWriter, utf8 } from "../bytes";
import { disabledText } from "../texts";

export const RAKNET_MAGIC = Uint8Array.from([
	0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12,
	0x34, 0x56, 0x78,
]);
export const UNCONNECTED_PING = 0x01;
export const UNCONNECTED_PING_OPEN = 0x02;
export const UNCONNECTED_PONG = 0x1c;
export const OPEN_CONNECTION_REQUEST_1 = 0x05;

const MOTD_UNSAFE = /[;\r\n\0]/g;
const MAX_SUB_MOTD_CHARS = 64;

export interface BedrockServerInfo {
	/**
	 * v4: set for a `disabled` server; its MOTD then says why it will not
	 * wake (Bedrock has no join-time message, the MOTD is the only text).
	 */
	disabledReason?: WakeDisabledReason;
	/** Public IPv4 game port (advertised in the MOTD). */
	gamePort: number;
	maxPlayers: number;
	name: string;
	/** Stable per-IP server GUID. */
	serverGuid: bigint;
}

function hasMagic(reader: ByteReader): boolean {
	const magic = reader.take(RAKNET_MAGIC.length);
	if (!magic) {
		return false;
	}
	for (let i = 0; i < RAKNET_MAGIC.length; i += 1) {
		if (magic[i] !== RAKNET_MAGIC[i]) {
			return false;
		}
	}
	return true;
}

const sanitize = (text: string): string =>
	text.replace(MOTD_UNSAFE, " ").trim().slice(0, MAX_SUB_MOTD_CHARS);

/** `MCPE;<motd>;<protocol>;<version>;<online>;<max>;<guid>;<subMotd>;<mode>;<modeNum>;<v4>;<v6>;` */
export function bedrockMotd(info: BedrockServerInfo): string {
	return [
		"MCPE",
		sanitize(
			info.disabledReason
				? disabledText(info.disabledReason)
				: WAKER_TEXT.bedrockMotd
		),
		"0",
		"Waking",
		"0",
		String(Math.max(info.maxPlayers, 0)),
		BigInt.asUintN(64, info.serverGuid).toString(),
		sanitize(info.name) || "Minecraft",
		"Survival",
		"1",
		String(info.gamePort),
		String(info.gamePort + 1),
		"",
	].join(";");
}

export function pongReply(time: bigint, info: BedrockServerInfo): Uint8Array {
	const motd = utf8(bedrockMotd(info));
	return new ByteWriter()
		.u8(UNCONNECTED_PONG)
		.u64be(time)
		.u64be(info.serverGuid)
		.bytes(RAKNET_MAGIC)
		.u16be(motd.length)
		.bytes(motd)
		.finish();
}

export interface RaknetResult {
	kind: "ping" | "connect" | "ignored";
	reply?: Uint8Array;
	wake: boolean;
}

/** Decide how to answer one datagram received on the Bedrock port. */
export function handleRaknetDatagram(
	data: Uint8Array,
	info: BedrockServerInfo
): RaknetResult {
	const reader = new ByteReader(data);
	const id = reader.u8();
	if (id === UNCONNECTED_PING || id === UNCONNECTED_PING_OPEN) {
		const time = reader.u64be();
		if (time === null || !hasMagic(reader)) {
			return { kind: "ignored", wake: false };
		}
		return { kind: "ping", reply: pongReply(time, info), wake: false };
	}
	if (id === OPEN_CONNECTION_REQUEST_1 && hasMagic(reader)) {
		return { kind: "connect", wake: true };
	}
	return { kind: "ignored", wake: false };
}

// ---------------------------------------------------------------------------
// client-side builders / parsers (tests and the dev tool)
// ---------------------------------------------------------------------------

export function buildUnconnectedPing(
	time: bigint,
	clientGuid: bigint
): Uint8Array {
	return new ByteWriter()
		.u8(UNCONNECTED_PING)
		.u64be(time)
		.bytes(RAKNET_MAGIC)
		.u64be(clientGuid)
		.finish();
}

export function buildOpenConnectionRequest1(mtu = 1492): Uint8Array {
	const writer = new ByteWriter()
		.u8(OPEN_CONNECTION_REQUEST_1)
		.bytes(RAKNET_MAGIC)
		.u8(11);
	// IP (20) + UDP (8) headers are part of the MTU the client probes.
	const padding = Math.max(mtu - 28 - 18, 0);
	return writer.bytes(new Uint8Array(padding)).finish();
}

export function parsePong(
	data: Uint8Array
): { motd: string; serverGuid: bigint; time: bigint } | null {
	const reader = new ByteReader(data);
	if (reader.u8() !== UNCONNECTED_PONG) {
		return null;
	}
	const time = reader.u64be();
	const serverGuid = reader.u64be();
	if (time === null || serverGuid === null || !hasMagic(reader)) {
		return null;
	}
	const length = reader.u16be();
	const motd = length === null ? null : reader.take(length);
	if (!motd) {
		return null;
	}
	return { motd: new TextDecoder().decode(motd), serverGuid, time };
}
