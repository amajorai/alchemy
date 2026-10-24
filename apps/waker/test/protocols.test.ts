import { describe, expect, test } from "bun:test";

import { WAKER_TEXT } from "@alchemy/shared/waker";

import { ByteWriter, concatBytes } from "../src/bytes";
import {
	buildHandshake,
	buildLoginStart,
	decodeVarInt,
	encodeVarInt,
	JAVA_DISABLED_TEXT,
	JAVA_MAX_INPUT_BYTES,
	javaPacket,
	legacyPingReply,
	MinecraftJavaSession,
	parseJavaPacket,
	readJavaString,
} from "../src/protocols/minecraft-java";
import {
	buildOpenConnectionRequest1,
	buildUnconnectedPing,
	handleRaknetDatagram,
	parsePong,
	RAKNET_MAGIC,
} from "../src/protocols/raknet";
import {
	A2S_PLAYER,
	A2S_RULES,
	buildChallengedRequest,
	buildConnect,
	buildGetChallenge,
	buildInfoRequest,
	buildSnsChallengeRequest,
	ChallengeStore,
	handleSourceDatagram,
	parseChallengeReply,
	parseConnectChallengeReply,
	parseConnectReject,
	parseInfoReply,
} from "../src/protocols/source";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("minecraft java", () => {
	const info = { maxPlayers: 20, state: "hibernated" as const };

	test("VarInt round-trips, including negatives", () => {
		for (const value of [0, 1, 127, 128, 255, 25_565, 2_147_483_647, -1]) {
			const encoded = encodeVarInt(value);
			expect(decodeVarInt(encoded, 0)).toEqual({
				size: encoded.length,
				value,
			});
		}
		expect(hex(encodeVarInt(300))).toBe("ac02");
		expect(hex(encodeVarInt(-1))).toBe("ffffffff0f");
		expect(decodeVarInt(Uint8Array.from([0x80]), 0)).toBeNull();
		expect(() =>
			decodeVarInt(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0)
		).toThrow();
	});

	test("status request -> sleeping status JSON, ping -> pong + close", () => {
		const session = new MinecraftJavaSession(info);
		const first = session.push(
			concatBytes([
				buildHandshake("play.example.com", 25_565, 1),
				javaPacket(0x00, new Uint8Array()),
			])
		);
		expect(first.close).toBe(false);
		expect(first.replies).toHaveLength(1);
		const status = parseJavaPacket(first.replies[0] as Uint8Array);
		expect(status?.id).toBe(0);
		const json = JSON.parse(readJavaString(status?.payload as Uint8Array));
		expect(json).toEqual({
			description: { text: WAKER_TEXT.javaMotd },
			enforcesSecureChat: false,
			players: { max: 20, online: 0, sample: [] },
			version: { name: WAKER_TEXT.javaVersionName, protocol: -1 },
		});

		const payload = new ByteWriter().u64be(0x0102030405060708n).finish();
		const second = session.push(javaPacket(0x01, payload));
		expect(second.close).toBe(true);
		expect(hex(second.replies[0] as Uint8Array)).toBe(
			hex(javaPacket(0x01, payload))
		);
		expect(second.wake).toBeUndefined();
		expect(session.finished).toBe(true);
	});

	test("handles packets split across chunks", () => {
		const session = new MinecraftJavaSession(info);
		const bytes = concatBytes([
			buildHandshake("x", 25_565, 1),
			javaPacket(0x00, new Uint8Array()),
		]);
		expect(session.push(bytes.subarray(0, 3)).replies).toHaveLength(0);
		expect(session.push(bytes.subarray(3)).replies).toHaveLength(1);
	});

	test("login start -> disconnect with JSON reason + wake with username", () => {
		const session = new MinecraftJavaSession(info);
		const step = session.push(
			concatBytes([
				buildHandshake("1.2.3.4", 25_565, 2),
				buildLoginStart("Notch"),
			])
		);
		expect(step.close).toBe(true);
		expect(step.wake).toEqual({ username: "Notch" });
		const reply = parseJavaPacket(step.replies[0] as Uint8Array);
		expect(reply?.id).toBe(0);
		expect(JSON.parse(readJavaString(reply?.payload as Uint8Array))).toEqual({
			text: WAKER_TEXT.javaDisconnect,
		});
	});

	test("transfer intent (3) is treated like login; bad usernames are dropped", () => {
		const session = new MinecraftJavaSession(info);
		const step = session.push(
			concatBytes([
				buildHandshake("h", 25_565, 3),
				buildLoginStart("bad name!"),
			])
		);
		expect(step.wake).toEqual({});
	});

	test("disabled servers get the ask-the-owner text", () => {
		const session = new MinecraftJavaSession({ ...info, state: "disabled" });
		const step = session.push(
			concatBytes([buildHandshake("h", 25_565, 2), buildLoginStart("Steve")])
		);
		const reply = parseJavaPacket(step.replies[0] as Uint8Array);
		expect(readJavaString(reply?.payload as Uint8Array)).toContain(
			JAVA_DISABLED_TEXT
		);
	});

	test("legacy 0xFE ping -> 0xFF kick string, no wake", () => {
		const session = new MinecraftJavaSession(info);
		const step = session.push(Uint8Array.from([0xfe, 0x01]));
		expect(step.close).toBe(true);
		expect(step.wake).toBeUndefined();
		const reply = step.replies[0] as Uint8Array;
		expect(reply[0]).toBe(0xff);
		const chars = ((reply[1] ?? 0) << 8) | (reply[2] ?? 0);
		expect(reply.length).toBe(3 + chars * 2);
		const text = Buffer.from(reply.subarray(3)).swap16().toString("utf16le");
		expect(text.split("\0")).toEqual([
			"§1",
			"127",
			WAKER_TEXT.javaVersionName,
			WAKER_TEXT.javaMotd,
			"0",
			"20",
		]);
		expect(hex(reply)).toBe(hex(legacyPingReply(info)));
	});

	test("garbage and oversize input close the connection", () => {
		expect(
			new MinecraftJavaSession(info).push(Uint8Array.from([0x05, 0x07])).close
		).toBe(false);
		const bad = new MinecraftJavaSession(info).push(
			Uint8Array.from([0x02, 0x05, 0x00])
		);
		expect(bad.close).toBe(true);
		const flood = new MinecraftJavaSession(info).push(
			new Uint8Array(JAVA_MAX_INPUT_BYTES + 1)
		);
		expect(flood.close).toBe(true);
		const unknownState = new MinecraftJavaSession(info).push(
			buildHandshake("h", 1, 9)
		);
		expect(unknownState.close).toBe(true);
	});
});

describe("source", () => {
	const info = {
		gameId: "tf2" as const,
		gamePort: 27_015,
		maxPlayers: 24,
		name: "My Server",
	};
	const now = 1_000_000;

	test("A2S_INFO without challenge -> S2C_CHALLENGE, with challenge -> info", () => {
		const challenges = new ChallengeStore();
		const context = { challenges, info, now, source: "198.51.100.7" };
		const first = handleSourceDatagram(buildInfoRequest(), context);
		expect(first.kind).toBe("challenge");
		expect(first.wake).toBe(false);
		const reply = first.reply as Uint8Array;
		expect(hex(reply.subarray(0, 5))).toBe("ffffffff41");
		expect(reply.length).toBe(9);
		const challenge = parseChallengeReply(reply) as number;

		const second = handleSourceDatagram(buildInfoRequest(challenge), context);
		expect(second.kind).toBe("info");
		expect(second.wake).toBe(false);
		expect(parseInfoReply(second.reply as Uint8Array)).toEqual({
			appId: 440,
			folder: "tf",
			game: "Team Fortress",
			map: "sleeping",
			maxPlayers: 24,
			name: `${WAKER_TEXT.sourceNamePrefix}My Server`,
			players: 0,
			port: 27_015,
		});

		// The challenge is per source IP.
		const other = handleSourceDatagram(buildInfoRequest(challenge), {
			...context,
			source: "203.0.113.1",
		});
		expect(other.kind).toBe("challenge");
		// …and expires.
		const expired = handleSourceDatagram(buildInfoRequest(challenge), {
			...context,
			now: now + 31_000,
		});
		expect(expired.kind).toBe("challenge");
	});

	test("CS2 info uses csgo/730 and truncates long names to 63 bytes", () => {
		const challenges = new ChallengeStore();
		const context = {
			challenges,
			info: { ...info, gameId: "cs2" as const, name: "é".repeat(80) },
			now,
			source: "198.51.100.7",
		};
		const challenge = parseChallengeReply(
			handleSourceDatagram(buildInfoRequest(), context).reply as Uint8Array
		) as number;
		const parsed = parseInfoReply(
			handleSourceDatagram(buildInfoRequest(challenge), context)
				.reply as Uint8Array
		);
		expect(parsed?.appId).toBe(730);
		expect(parsed?.folder).toBe("csgo");
		expect(parsed?.game).toBe("Counter-Strike 2");
		expect(Buffer.byteLength(parsed?.name ?? "")).toBeLessThanOrEqual(63);
		expect(parsed?.name.startsWith(WAKER_TEXT.sourceNamePrefix)).toBe(true);
	});

	test("A2S_PLAYER / A2S_RULES: challenge then empty lists", () => {
		const challenges = new ChallengeStore();
		const context = { challenges, info, now, source: "198.51.100.7" };
		const ask = handleSourceDatagram(
			buildChallengedRequest(A2S_PLAYER),
			context
		);
		const challenge = parseChallengeReply(ask.reply as Uint8Array) as number;
		expect(
			hex(
				handleSourceDatagram(
					buildChallengedRequest(A2S_PLAYER, challenge),
					context
				).reply as Uint8Array
			)
		).toBe("ffffffff4400");
		expect(
			hex(
				handleSourceDatagram(
					buildChallengedRequest(A2S_RULES, challenge),
					context
				).reply as Uint8Array
			)
		).toBe("ffffffff450000");
	});

	test("getchallenge 'q' -> connect challenge, no wake; echoed 'k' -> reject + wake", () => {
		const context = {
			challenges: new ChallengeStore(),
			info,
			now,
			source: "198.51.100.7",
		};
		const ask = handleSourceDatagram(buildGetChallenge(0x12_34_56_78), context);
		expect(ask.kind).toBe("challenge");
		expect(ask.wake).toBe(false);
		const challenge = parseConnectChallengeReply(ask.reply as Uint8Array);
		expect(challenge?.clientChallenge).toBe(0x12_34_56_78);
		const serverChallenge = challenge?.serverChallenge as number;

		// A spoofed connect cannot know the server challenge.
		const guessed = handleSourceDatagram(
			buildConnect(serverChallenge ^ 1, 0x12_34_56_78),
			context
		);
		expect(guessed).toEqual({ kind: "ignored", wake: false });
		// Nor can the same packet come from another address.
		expect(
			handleSourceDatagram(buildConnect(serverChallenge, 0x12_34_56_78), {
				...context,
				source: "203.0.113.9",
			}).wake
		).toBe(false);

		const join = handleSourceDatagram(
			buildConnect(serverChallenge, 0x12_34_56_78),
			context
		);
		expect(join.kind).toBe("connect");
		expect(join.wake).toBe(true);
		expect(parseConnectReject(join.reply as Uint8Array)).toEqual({
			challenge: 0x12_34_56_78,
			reason: WAKER_TEXT.sourceReject,
		});
	});

	test("CS2: only padded SNS handshake datagrams wake, without a reply", () => {
		const context = {
			challenges: new ChallengeStore(),
			info: { ...info, gameId: "cs2" as const },
			now,
			source: "198.51.100.7",
		};
		const join = handleSourceDatagram(buildSnsChallengeRequest(), context);
		expect(join).toEqual({ kind: "cs2_connect", wake: true });
		// Scanner noise: short, unpadded or of another message type.
		expect(
			handleSourceDatagram(new Uint8Array(64).fill(0x20), context).wake
		).toBe(false);
		expect(
			handleSourceDatagram(new Uint8Array(600).fill(0x20), context).wake
		).toBe(false);
		expect(
			handleSourceDatagram(buildSnsChallengeRequest().subarray(0, 100), context)
				.wake
		).toBe(false);
		const oversized = buildSnsChallengeRequest();
		new DataView(oversized.buffer).setUint16(1, 0xff_ff, true);
		expect(handleSourceDatagram(oversized, context).wake).toBe(false);
		// TF2 never treats netchannel traffic as a join.
		expect(
			handleSourceDatagram(buildSnsChallengeRequest(), { ...context, info })
				.wake
		).toBe(false);
	});

	test("unknown or malformed connectionless packets are ignored", () => {
		const context = {
			challenges: new ChallengeStore(),
			info,
			now,
			source: "198.51.100.7",
		};
		expect(
			handleSourceDatagram(
				Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x6b]),
				context
			).kind
		).toBe("ignored");
		const badInfo = new ByteWriter()
			.i32le(-1)
			.u8(0x54)
			.cString("Not The Query")
			.finish();
		expect(handleSourceDatagram(badInfo, context).kind).toBe("ignored");
	});

	test("challenge replies are never larger than the request (no amplification)", () => {
		const context = {
			challenges: new ChallengeStore(),
			info,
			now,
			source: "198.51.100.7",
		};
		for (const request of [
			buildInfoRequest(),
			buildChallengedRequest(A2S_PLAYER),
			buildChallengedRequest(A2S_RULES),
		]) {
			const reply = handleSourceDatagram(request, context).reply as Uint8Array;
			expect(reply.length).toBeLessThanOrEqual(request.length);
		}
	});
});

describe("raknet", () => {
	const info = {
		gamePort: 19_132,
		maxPlayers: 10,
		name: "Bed;rock\nWorld",
		serverGuid: 0x0102_0304_0506_0708n,
	};

	test("unconnected ping -> pong with sleeping MOTD", () => {
		const ping = buildUnconnectedPing(123_456n, 99n);
		expect(ping.length).toBe(33);
		const result = handleRaknetDatagram(ping, info);
		expect(result.kind).toBe("ping");
		expect(result.wake).toBe(false);
		const pong = parsePong(result.reply as Uint8Array);
		expect(pong?.time).toBe(123_456n);
		expect(pong?.serverGuid).toBe(info.serverGuid);
		expect(pong?.motd).toBe(
			`MCPE;${WAKER_TEXT.bedrockMotd};0;Waking;0;10;${info.serverGuid};Bed rock World;Survival;1;19132;19133;`
		);
	});

	test("open connection request 1 wakes, no reply", () => {
		const result = handleRaknetDatagram(buildOpenConnectionRequest1(), info);
		expect(result).toEqual({ kind: "connect", wake: true });
	});

	test("wrong magic is ignored", () => {
		const bad = buildUnconnectedPing(1n, 2n);
		bad[10] = 0x00;
		expect(handleRaknetDatagram(bad, info).kind).toBe("ignored");
		const request = Uint8Array.from([0x05, ...RAKNET_MAGIC.slice(0, 10)]);
		expect(handleRaknetDatagram(request, info).wake).toBe(false);
		expect(handleRaknetDatagram(Uint8Array.from([0x84, 1, 2]), info).kind).toBe(
			"ignored"
		);
	});
});
