import { afterAll, describe, expect, test } from "bun:test";
import {
	buildInfoRequest,
	buildPlayerRequest,
	parseA2sResponse,
	queryA2s,
	queryA2sInfo,
	queryA2sPlayers,
	SplitReassembler,
} from "../src/query/a2s";
import {
	decodeVarInt,
	encodeVarInt,
	packet,
	parseStatusResponse,
} from "../src/query/minecraft";
import {
	PullProgress,
	parseDockerSize,
	parseDockerStats,
} from "../src/runtime/docker";

function infoPacket(players: number, max: number, bots: number): Uint8Array {
	const enc = new TextEncoder();
	return Uint8Array.from([
		0xff,
		0xff,
		0xff,
		0xff,
		0x49,
		17,
		...enc.encode("My Server\0de_dust2\0csgo\0Counter-Strike 2\0"),
		0xda,
		0x02,
		players,
		max,
		bots,
		0x64,
		0x6c,
		0x00,
		0x01,
	]);
}

/** S2A_PLAYER packet: count, then index, name, int32 LE score, float32 LE duration. */
function playersPacket(
	players: { duration: number; name: string; score: number }[]
): Uint8Array {
	const enc = new TextEncoder();
	const bytes: number[] = [0xff, 0xff, 0xff, 0xff, 0x44, players.length];
	players.forEach((player, index) => {
		const tail = new DataView(new ArrayBuffer(8));
		tail.setInt32(0, player.score, true);
		tail.setFloat32(4, player.duration, true);
		bytes.push(
			index,
			...enc.encode(`${player.name}\0`),
			...new Uint8Array(tail.buffer)
		);
	});
	return Uint8Array.from(bytes);
}

/** Split `payload` into Source multi-packet datagrams (FE FF FF FF, id, total, number, size). */
function splitPackets(
	payload: Uint8Array,
	id: number,
	parts: number
): Uint8Array[] {
	const size = Math.ceil(payload.length / parts);
	const out: Uint8Array[] = [];
	for (let i = 0; i < parts; i += 1) {
		const header = new DataView(new ArrayBuffer(12));
		header.setUint32(0, 0xff_ff_ff_fe, true);
		header.setUint32(4, id, true);
		header.setUint8(8, parts);
		header.setUint8(9, i);
		header.setUint16(10, 1248, true);
		out.push(
			Uint8Array.from([
				...new Uint8Array(header.buffer),
				...payload.subarray(i * size, (i + 1) * size),
			])
		);
	}
	return out;
}

const MANY_PLAYERS = Array.from({ length: 40 }, (_, i) => ({
	duration: 60.6 + i,
	name: `player_with_a_long_name_${i}`,
	score: i - 3,
}));

const sockets: { close: () => void }[] = [];
afterAll(() => {
	for (const s of sockets) {
		s.close();
	}
});

describe("minecraft framing", () => {
	test("varint round trip incl. negative", () => {
		for (const n of [0, 1, 127, 128, 255, 25_565, 2_097_151, -1]) {
			expect(decodeVarInt(encodeVarInt(n), 0)?.value).toBe(n);
		}
		expect(decodeVarInt(Uint8Array.from([0x80]), 0)).toBeNull();
	});

	test("parses (possibly partial) status responses", () => {
		const json = new TextEncoder().encode(
			JSON.stringify({ players: { max: 20, online: 3 } })
		);
		const full = packet(
			0,
			Uint8Array.from([...encodeVarInt(json.length), ...json])
		);
		expect(parseStatusResponse(full.subarray(0, 5))).toBeNull();
		expect(parseStatusResponse(full)).toEqual({
			players: { max: 20, online: 3 },
		});
	});
});

describe("a2s", () => {
	test("parses info and challenge packets", () => {
		expect(parseA2sResponse(infoPacket(5, 10, 2))).toMatchObject({
			bots: 2,
			max: 10,
			name: "My Server",
			players: 5,
			type: "info",
		});
		const challenge = parseA2sResponse(
			Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x41, 1, 2, 3, 4])
		);
		expect(challenge?.type).toBe("challenge");
		expect(parseA2sResponse(Uint8Array.from([1, 2, 3]))).toBeNull();
	});

	test("query handles the challenge round trip over UDP", async () => {
		const challenge = Uint8Array.from([9, 8, 7, 6]);
		const server = await Bun.udpSocket({
			hostname: "127.0.0.1",
			socket: {
				data(sock, data, port, address) {
					const bytes = new Uint8Array(data);
					const expected = buildInfoRequest(challenge);
					if (bytes.length === expected.length) {
						sock.send(infoPacket(7, 24, 1), port, address);
					} else {
						sock.send(
							Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x41, ...challenge]),
							port,
							address
						);
					}
				},
			},
		});
		sockets.push(server);
		expect(await queryA2s("127.0.0.1", server.port, 2000)).toEqual({
			max: 24,
			online: 6,
		});
	});
});

describe("a2s players and multi-packet replies", () => {
	test("parses S2A_PLAYER", () => {
		expect(
			parseA2sResponse(
				playersPacket([
					{ duration: 12.4, name: "Heavy", score: 5 },
					{ duration: 0, name: "", score: 0 },
				])
			)
		).toEqual({
			players: [
				{ durationSeconds: 12, name: "Heavy", score: 5 },
				{ durationSeconds: 0, name: "", score: 0 },
			],
			type: "players",
		});
		expect(buildPlayerRequest()).toEqual(
			Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x55, 0xff, 0xff, 0xff, 0xff])
		);
	});

	test("reassembles 3 parts out of order, drops compressed and bad splits", () => {
		const payload = playersPacket(MANY_PLAYERS);
		const [a, b, c] = splitPackets(payload, 0x12_34, 3) as [
			Uint8Array,
			Uint8Array,
			Uint8Array,
		];
		const splits = new SplitReassembler();
		expect(splits.push(c)).toBeNull();
		expect(splits.push(a)).toBeNull();
		expect(splits.pending).toBe(1);
		const joined = splits.push(b);
		expect(joined).toEqual(payload);
		expect(splits.pending).toBe(0);
		const parsed = parseA2sResponse(joined as Uint8Array);
		expect(parsed?.type === "players" && parsed.players).toHaveLength(40);

		// Single packets pass through untouched.
		expect(splits.push(infoPacket(1, 2, 0))).toEqual(infoPacket(1, 2, 0));
		// bzip2-compressed (bit 31 of the id) is not supported.
		const [compressed] = splitPackets(payload, 0x80_00_00_01, 2);
		expect(splits.push(compressed as Uint8Array)).toBeNull();
		expect(splits.pending).toBe(0);
		// More than 16 parts, or a number past the total, is rejected.
		const [tooMany] = splitPackets(payload, 7, 17);
		expect(splits.push(tooMany as Uint8Array)).toBeNull();
		const bad = Uint8Array.from(a);
		bad[9] = 5;
		expect(splits.push(bad)).toBeNull();
		expect(splits.pending).toBe(0);
	});

	test("incomplete splits expire", () => {
		const splits = new SplitReassembler(100);
		const [first, second] = splitPackets(playersPacket(MANY_PLAYERS), 9, 2) as [
			Uint8Array,
			Uint8Array,
		];
		expect(splits.push(first, 0)).toBeNull();
		// Arrives after the reassembly timeout: the old part was dropped.
		expect(splits.push(second, 1000)).toBeNull();
		expect(splits.pending).toBe(1);
	});

	test("A2S_PLAYER and A2S_INFO over UDP with challenges and split replies", async () => {
		const challenge = Uint8Array.from([1, 3, 3, 7]);
		const challengeReply = Uint8Array.from([
			0xff,
			0xff,
			0xff,
			0xff,
			0x41,
			...challenge,
		]);
		const server = await Bun.udpSocket({
			hostname: "127.0.0.1",
			socket: {
				data(sock, data, port, address) {
					const bytes = new Uint8Array(data);
					const hasChallenge =
						bytes.length >= 4 &&
						challenge.every((b, i) => bytes[bytes.length - 4 + i] === b);
					if (!hasChallenge) {
						sock.send(challengeReply, port, address);
						return;
					}
					if (bytes[4] === 0x55) {
						const parts = splitPackets(playersPacket(MANY_PLAYERS), 42, 3);
						for (const part of [parts[2], parts[0], parts[1]]) {
							sock.send(part as Uint8Array, port, address);
						}
						return;
					}
					for (const part of splitPackets(infoPacket(40, 64, 2), 43, 2)) {
						sock.send(part, port, address);
					}
				},
			},
		});
		sockets.push(server);
		const players = await queryA2sPlayers("127.0.0.1", server.port, 2000);
		expect(players).toHaveLength(40);
		expect(players?.[39]).toEqual({
			durationSeconds: 100,
			name: "player_with_a_long_name_39",
			score: 36,
		});
		expect(await queryA2sInfo("127.0.0.1", server.port, 2000)).toEqual({
			bots: 2,
			max: 64,
			name: "My Server",
			players: 40,
		});
	});

	test("unreachable servers resolve null", async () => {
		const server = await Bun.udpSocket({ hostname: "127.0.0.1" });
		const { port } = server;
		server.close();
		expect(await queryA2sPlayers("127.0.0.1", port, 300)).toBeNull();
	});
});

describe("docker parsing", () => {
	test("sizes and stats", () => {
		expect(parseDockerSize("512MiB")).toBe(512 * 1024 * 1024);
		expect(parseDockerSize("1.5GB")).toBe(1_500_000_000);
		expect(
			parseDockerStats('{"CPUPerc":"12.50%","MemUsage":"1GiB / 4GiB"}')
		).toEqual({
			cpuPercent: 12.5,
			memoryBytes: 1024 ** 3,
			memoryLimitBytes: 4 * 1024 ** 3,
		});
		expect(parseDockerStats("garbage").cpuPercent).toBe(0);
	});

	test("pull progress", () => {
		const progress = new PullProgress();
		expect(
			progress.update("latest: Pulling from itzg/minecraft-server")
		).toBeNull();
		expect(progress.update("aaaaaaaaaaaa: Pulling fs layer")).toBe(0);
		expect(progress.update("bbbbbbbbbbbb: Already exists")).toBe(0.5);
		expect(progress.update("aaaaaaaaaaaa: Pull complete")).toBe(1);
	});
});
