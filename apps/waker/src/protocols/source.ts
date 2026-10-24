/**
 * Source engine (TF2 / CS2) connectionless UDP packets for a sleeping
 * server. All connectionless packets start with `FF FF FF FF` followed by a
 * type byte; integers are little-endian.
 *
 *   A2S_INFO   'T' "Source Engine Query\0" [+ int32 challenge] -> 'A' challenge | 'I' info
 *   A2S_PLAYER 'U' int32 challenge                           -> 'A' challenge | 'D' (0 players)
 *   A2S_RULES  'V' int32 challenge                           -> 'A' challenge | 'E' (0 rules)
 *   A2S_SERVERQUERY_GETCHALLENGE 'W'                         -> 'A' challenge
 *   A2S_GETCHALLENGE 'q' int32 clientChallenge "0000000000\0" -> 'A' S2C_CHALLENGE (connect form)
 *   C2S_CONNECT 'k' int32 protocol int32 auth int32 serverChallenge int32 clientChallenge ...
 *                                                           -> '9' S2C_CONNREJECT (+ wake)
 *
 * A TF2 join only wakes the server once the client echoed the challenge the
 * waker handed out for its 'q' (the regular Source connect handshake), so a
 * single spoofed packet cannot wake a server.
 *
 * CS2 joins through Steam Networking Sockets, whose datagrams are not
 * connectionless. Its first packet is a padded ChallengeRequest
 * (`u8 msgId, u16le msgLength, protobuf`, padded to 512 bytes); only a
 * datagram of that shape counts as a join attempt (wake, no reply). It
 * cannot prove a return route, so the control plane's per-server wake
 * budget bounds spoofed wakes.
 *
 * Queries never wake the server (server browsers and master crawlers send
 * them all the time). Info/player/rules answers are only sent once the
 * source proved it owns its address by echoing a challenge, so they cannot
 * be used for reflection.
 */
import type { WakeDisabledReason } from "@alchemy/shared/waker";
import { WAKER_TEXT } from "@alchemy/shared/waker";

import { ByteReader, ByteWriter, randomInt32, truncateUtf8 } from "../bytes";
import { disabledText } from "../texts";

export const CONNECTIONLESS_HEADER = -1;
export const A2S_INFO = 0x54;
export const A2S_PLAYER = 0x55;
export const A2S_RULES = 0x56;
export const A2S_SERVERQUERY_GETCHALLENGE = 0x57;
export const A2S_GETCHALLENGE = 0x71;
export const C2S_CONNECT = 0x6b;
export const S2C_CHALLENGE = 0x41;
export const S2A_INFO = 0x49;
export const S2A_PLAYER = 0x44;
export const S2A_RULES = 0x45;
export const S2C_CONNREJECT = 0x39;

export const A2S_INFO_PAYLOAD = "Source Engine Query";
/** Challenges are valid this long. */
export const CHALLENGE_TTL_MS = 30_000;
/** Steam Networking Sockets pads connection handshake packets to this size. */
export const CS2_CONNECT_MIN_BYTES = 512;
/** Steam Networking Sockets UDP message ids that open a connection. */
export const SNS_CHALLENGE_REQUEST = 32;
export const SNS_CONNECT_REQUEST = 34;
/** `S2C_MAGICVERSION` of the connect-form S2C_CHALLENGE. */
export const S2C_MAGICVERSION = 0x5a_4f_49_33;
export const PROTOCOL_STEAM = 3;
/** Size of the SNS padded-message header (`u8 msgId`, `u16le msgLength`). */
const SNS_PADDED_HEADER_BYTES = 3;

const SOURCE_PROTOCOL = 17;
const MAX_NAME_BYTES = 63;
const EDF_PORT = 0x80;
const SERVER_TYPE_DEDICATED = 0x64; // 'd'
const ENVIRONMENT_LINUX = 0x6c; // 'l'
const MAX_CHALLENGE_ENTRIES = 50_000;

export type SourceGameId = "tf2" | "cs2";

export interface SourceServerInfo {
	/** v4: set for a `disabled` server; the connect reject then says why. */
	disabledReason?: WakeDisabledReason;
	gameId: SourceGameId;
	/** Public game port (advertised in the EDF). */
	gamePort: number;
	maxPlayers: number;
	name: string;
}

const GAME_META: Record<
	SourceGameId,
	{ appId: number; folder: string; game: string }
> = {
	cs2: { appId: 730, folder: "csgo", game: "Counter-Strike 2" },
	tf2: { appId: 440, folder: "tf", game: "Team Fortress" },
};

/** Per-source-IP random challenges, kept {@link CHALLENGE_TTL_MS}. */
export class ChallengeStore {
	private readonly entries = new Map<
		string,
		{ challenge: number; expiresAt: number }
	>();
	private readonly ttlMs: number;

	constructor(ttlMs = CHALLENGE_TTL_MS) {
		this.ttlMs = ttlMs;
	}

	get size(): number {
		return this.entries.size;
	}

	/** The current challenge of `source` (a new one when absent or expired). */
	issue(source: string, now = Date.now()): number {
		const existing = this.entries.get(source);
		if (existing && existing.expiresAt > now) {
			return existing.challenge;
		}
		if (this.entries.size >= MAX_CHALLENGE_ENTRIES) {
			this.prune(now);
		}
		if (this.entries.size >= MAX_CHALLENGE_ENTRIES) {
			// Still full of live entries: drop the oldest insertion.
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) {
				this.entries.delete(oldest);
			}
		}
		const challenge = randomInt32();
		this.entries.set(source, { challenge, expiresAt: now + this.ttlMs });
		return challenge;
	}

	verify(source: string, challenge: number, now = Date.now()): boolean {
		const entry = this.entries.get(source);
		return Boolean(
			entry && entry.expiresAt > now && entry.challenge === challenge
		);
	}

	prune(now = Date.now()): void {
		for (const [source, entry] of this.entries) {
			if (entry.expiresAt <= now) {
				this.entries.delete(source);
			}
		}
	}
}

function header(): ByteWriter {
	return new ByteWriter().i32le(CONNECTIONLESS_HEADER);
}

export function challengeReply(challenge: number): Uint8Array {
	return header().u8(S2C_CHALLENGE).i32le(challenge).finish();
}

export function infoReply(info: SourceServerInfo): Uint8Array {
	const meta = GAME_META[info.gameId];
	const name = truncateUtf8(
		`${WAKER_TEXT.sourceNamePrefix}${info.name}`,
		MAX_NAME_BYTES
	);
	return header()
		.u8(S2A_INFO)
		.u8(SOURCE_PROTOCOL)
		.cString(name)
		.cString("sleeping")
		.cString(meta.folder)
		.cString(meta.game)
		.u16le(meta.appId)
		.u8(0) // players
		.u8(Math.min(Math.max(info.maxPlayers, 0), 255))
		.u8(0) // bots
		.u8(SERVER_TYPE_DEDICATED)
		.u8(ENVIRONMENT_LINUX)
		.u8(0) // visibility: public
		.u8(0) // VAC: unsecured (nothing is running)
		.cString("1.0.0.0")
		.u8(EDF_PORT)
		.u16le(info.gamePort)
		.finish();
}

/**
 * Connect-form S2C_CHALLENGE answering an A2S_GETCHALLENGE 'q': the client
 * echoes `serverChallenge` in its C2S_CONNECT 'k'. No game-server Steam id
 * (nothing is running), insecure.
 */
export function connectChallengeReply(
	serverChallenge: number,
	clientChallenge: number
): Uint8Array {
	return header()
		.u8(S2C_CHALLENGE)
		.i32le(S2C_MAGICVERSION)
		.i32le(serverChallenge)
		.i32le(clientChallenge)
		.i32le(PROTOCOL_STEAM)
		.u16le(0) // steam2 encryption key length
		.i32le(0) // game server Steam id (low)
		.i32le(0) // game server Steam id (high)
		.u8(0) // not VAC secured
		.cString("000000")
		.finish();
}

export function emptyPlayersReply(): Uint8Array {
	return header().u8(S2A_PLAYER).u8(0).finish();
}

export function emptyRulesReply(): Uint8Array {
	return header().u8(S2A_RULES).u16le(0).finish();
}

export function connectRejectReply(
	clientChallenge: number,
	disabledReason?: WakeDisabledReason
): Uint8Array {
	return header()
		.u8(S2C_CONNREJECT)
		.i32le(clientChallenge)
		.cString(
			disabledReason ? disabledText(disabledReason) : WAKER_TEXT.sourceReject
		)
		.finish();
}

export interface SourceContext {
	challenges: ChallengeStore;
	info: SourceServerInfo;
	now?: number;
	/** Source IP of the datagram (challenges are per IP). */
	source: string;
}

export type SourcePacketKind =
	| "info"
	| "players"
	| "rules"
	| "challenge"
	| "connect"
	| "cs2_connect"
	| "ignored";

export interface SourceResult {
	kind: SourcePacketKind;
	reply?: Uint8Array;
	/** The datagram was a join attempt. */
	wake: boolean;
}

const ignored: SourceResult = { kind: "ignored", wake: false };

/** A Steam Networking Sockets padded handshake datagram (CS2 join). */
export function isSnsConnectDatagram(data: Uint8Array): boolean {
	if (data.length < CS2_CONNECT_MIN_BYTES) {
		return false;
	}
	const reader = new ByteReader(data);
	const msgId = reader.u8();
	const msgLength = reader.u16le();
	if (
		msgLength === null ||
		(msgId !== SNS_CHALLENGE_REQUEST && msgId !== SNS_CONNECT_REQUEST)
	) {
		return false;
	}
	return msgLength > 0 && msgLength <= data.length - SNS_PADDED_HEADER_BYTES;
}

function handleConnect(
	reader: ByteReader,
	context: SourceContext
): SourceResult {
	reader.i32le(); // protocol version
	reader.i32le(); // auth protocol
	const serverChallenge = reader.i32le();
	const clientChallenge = reader.i32le();
	if (
		serverChallenge === null ||
		clientChallenge === null ||
		!context.challenges.verify(context.source, serverChallenge, context.now)
	) {
		return ignored;
	}
	return {
		kind: "connect",
		reply: connectRejectReply(clientChallenge, context.info.disabledReason),
		wake: true,
	};
}

function answerWithChallenge(
	reader: ByteReader,
	context: SourceContext,
	kind: "info" | "players" | "rules",
	answer: () => Uint8Array
): SourceResult {
	const challenge = reader.i32le();
	if (
		challenge !== null &&
		context.challenges.verify(context.source, challenge, context.now)
	) {
		return { kind, reply: answer(), wake: false };
	}
	return {
		kind: "challenge",
		reply: challengeReply(
			context.challenges.issue(context.source, context.now)
		),
		wake: false,
	};
}

/** Decide how to answer one datagram received on a Source game port. */
export function handleSourceDatagram(
	data: Uint8Array,
	context: SourceContext
): SourceResult {
	const reader = new ByteReader(data);
	const first = reader.i32le();
	if (first !== CONNECTIONLESS_HEADER) {
		if (context.info.gameId === "cs2" && isSnsConnectDatagram(data)) {
			return { kind: "cs2_connect", wake: true };
		}
		return ignored;
	}
	const type = reader.u8();
	switch (type) {
		case A2S_INFO: {
			if (reader.cString() !== A2S_INFO_PAYLOAD) {
				return ignored;
			}
			return answerWithChallenge(reader, context, "info", () =>
				infoReply(context.info)
			);
		}
		case A2S_PLAYER:
			return answerWithChallenge(reader, context, "players", emptyPlayersReply);
		case A2S_RULES:
			return answerWithChallenge(reader, context, "rules", emptyRulesReply);
		case A2S_SERVERQUERY_GETCHALLENGE:
			return {
				kind: "challenge",
				reply: challengeReply(
					context.challenges.issue(context.source, context.now)
				),
				wake: false,
			};
		case A2S_GETCHALLENGE: {
			const clientChallenge = reader.i32le();
			if (clientChallenge === null) {
				return ignored;
			}
			return {
				kind: "challenge",
				reply: connectChallengeReply(
					context.challenges.issue(context.source, context.now),
					clientChallenge
				),
				wake: false,
			};
		}
		case C2S_CONNECT:
			return handleConnect(reader, context);
		default:
			return ignored;
	}
}

// ---------------------------------------------------------------------------
// client-side builders / parsers (tests and the dev tool)
// ---------------------------------------------------------------------------

export function buildInfoRequest(challenge?: number): Uint8Array {
	const writer = header().u8(A2S_INFO).cString(A2S_INFO_PAYLOAD);
	if (challenge !== undefined) {
		writer.i32le(challenge);
	}
	return writer.finish();
}

export function buildChallengedRequest(
	type: typeof A2S_PLAYER | typeof A2S_RULES,
	challenge = -1
): Uint8Array {
	return header().u8(type).i32le(challenge).finish();
}

export function buildGetChallenge(clientChallenge: number): Uint8Array {
	return header()
		.u8(A2S_GETCHALLENGE)
		.i32le(clientChallenge)
		.cString("0000000000")
		.finish();
}

/** C2S_CONNECT 'k' echoing the server challenge from {@link connectChallengeReply}. */
export function buildConnect(
	serverChallenge: number,
	clientChallenge: number,
	protocolVersion = 24
): Uint8Array {
	return header()
		.u8(C2S_CONNECT)
		.i32le(protocolVersion)
		.i32le(PROTOCOL_STEAM)
		.i32le(serverChallenge)
		.i32le(clientChallenge)
		.cString("player")
		.cString("")
		.finish();
}

/** Padded Steam Networking Sockets ChallengeRequest (what a CS2 client sends first). */
export function buildSnsChallengeRequest(bodyLength = 20): Uint8Array {
	const packet = new Uint8Array(CS2_CONNECT_MIN_BYTES);
	packet[0] = SNS_CHALLENGE_REQUEST;
	new DataView(packet.buffer).setUint16(1, bodyLength, true);
	packet.fill(
		0x08,
		SNS_PADDED_HEADER_BYTES,
		SNS_PADDED_HEADER_BYTES + bodyLength
	);
	return packet;
}

/** `{ serverChallenge, clientChallenge }` from a connect-form S2C_CHALLENGE, or null. */
export function parseConnectChallengeReply(
	data: Uint8Array
): { clientChallenge: number; serverChallenge: number } | null {
	const reader = new ByteReader(data);
	if (
		reader.i32le() !== CONNECTIONLESS_HEADER ||
		reader.u8() !== S2C_CHALLENGE ||
		reader.i32le() !== S2C_MAGICVERSION
	) {
		return null;
	}
	const serverChallenge = reader.i32le();
	const clientChallenge = reader.i32le();
	return serverChallenge === null || clientChallenge === null
		? null
		: { clientChallenge, serverChallenge };
}

export interface ParsedInfo {
	appId: number;
	folder: string;
	game: string;
	map: string;
	maxPlayers: number;
	name: string;
	players: number;
	port: number | null;
}

export function parseInfoReply(data: Uint8Array): ParsedInfo | null {
	const reader = new ByteReader(data);
	if (reader.i32le() !== CONNECTIONLESS_HEADER || reader.u8() !== S2A_INFO) {
		return null;
	}
	reader.u8(); // protocol
	const name = reader.cString();
	const map = reader.cString();
	const folder = reader.cString();
	const game = reader.cString();
	const appIdLow = reader.u8();
	const appIdHigh = reader.u8();
	const players = reader.u8();
	const maxPlayers = reader.u8();
	if (
		name === null ||
		map === null ||
		folder === null ||
		game === null ||
		appIdLow === null ||
		appIdHigh === null ||
		players === null ||
		maxPlayers === null
	) {
		return null;
	}
	reader.take(5); // bots, type, environment, visibility, vac
	reader.cString(); // version
	const edf = reader.u8();
	let port: number | null = null;
	if (edf !== null && (edf & EDF_PORT) !== 0) {
		const low = reader.u8();
		const high = reader.u8();
		port = low === null || high === null ? null : low | (high << 8);
	}
	return {
		appId: appIdLow | (appIdHigh << 8),
		folder,
		game,
		map,
		maxPlayers,
		name,
		players,
		port,
	};
}

/** Challenge from an S2C_CHALLENGE reply, or null. */
export function parseChallengeReply(data: Uint8Array): number | null {
	const reader = new ByteReader(data);
	if (
		reader.i32le() !== CONNECTIONLESS_HEADER ||
		reader.u8() !== S2C_CHALLENGE
	) {
		return null;
	}
	return reader.i32le();
}

/** `{ challenge, reason }` from an S2C_CONNREJECT reply, or null. */
export function parseConnectReject(
	data: Uint8Array
): { challenge: number; reason: string } | null {
	const reader = new ByteReader(data);
	if (
		reader.i32le() !== CONNECTIONLESS_HEADER ||
		reader.u8() !== S2C_CONNREJECT
	) {
		return null;
	}
	const challenge = reader.i32le();
	const reason = reader.cString();
	return challenge === null || reason === null ? null : { challenge, reason };
}
