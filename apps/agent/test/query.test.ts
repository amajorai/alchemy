import { afterAll, describe, expect, test } from "bun:test";
import { buildInfoRequest, parseA2sResponse, queryA2s } from "../src/query/a2s";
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
