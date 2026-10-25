/**
 * End-to-end: a real Waker on loopback addresses (127.0.0.x stand in for
 * Floating IPs), real TCP/UDP sockets, an in-memory control plane.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { WakerAssignment } from "@alchemy/shared/waker";
import { WAKER_TEXT } from "@alchemy/shared/waker";

import { concatBytes } from "../src/bytes";
import { FakeControl } from "../src/dev";
import {
	buildHandshake,
	buildLoginStart,
	JAVA_DISABLED_TEXT,
	javaPacket,
	parseJavaPacket,
	readJavaString,
} from "../src/protocols/minecraft-java";
import {
	buildOpenConnectionRequest1,
	buildUnconnectedPing,
	parsePong,
} from "../src/protocols/raknet";
import {
	buildConnect,
	buildGetChallenge,
	buildInfoRequest,
	buildSnsChallengeRequest,
	parseChallengeReply,
	parseConnectChallengeReply,
	parseConnectReject,
	parseInfoReply,
} from "../src/protocols/source";
import { UDP_REPLIES_PER_SOURCE_PER_SECOND, Waker } from "../src/waker";

const JAVA_IP = "127.0.0.2";
const TF2_IP = "127.0.0.3";
const CS2_IP = "127.0.0.4";
const BEDROCK_IP = "127.0.0.5";
const DISABLED_IP = "127.0.0.6";
const LATE_IP = "127.0.0.7";
const UNASSIGNED_IP = "127.0.0.9";

const sourcePorts: WakerAssignment["ports"] = [
	{ port: 27_015, protocol: "tcp" },
	{ port: 27_015, protocol: "udp" },
	{ port: 27_020, protocol: "udp" },
];

const assignments: WakerAssignment[] = [
	{
		gameId: "minecraft-java",
		ip: JAVA_IP,
		maxPlayers: 20,
		name: "Java",
		ports: [{ port: 25_565, protocol: "tcp" }],
		serverId: "java",
		state: "hibernated",
	},
	{
		gameId: "tf2",
		ip: TF2_IP,
		maxPlayers: 24,
		name: "Two Fort",
		ports: sourcePorts,
		serverId: "tf2",
		state: "hibernated",
	},
	{
		gameId: "cs2",
		ip: CS2_IP,
		maxPlayers: 10,
		name: "Dust",
		ports: sourcePorts,
		serverId: "cs2",
		state: "hibernated",
	},
	{
		gameId: "minecraft-bedrock",
		ip: BEDROCK_IP,
		maxPlayers: 10,
		name: "Bedrock",
		ports: [{ port: 19_132, protocol: "udp" }],
		serverId: "bedrock",
		state: "hibernated",
	},
	{
		gameId: "minecraft-java",
		ip: DISABLED_IP,
		maxPlayers: 20,
		name: "Disabled",
		ports: [{ port: 25_565, protocol: "tcp" }],
		serverId: "disabled",
		state: "disabled",
	},
];

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for condition");
		}
		await sleep(20);
	}
}

/** Send bytes over TCP and collect everything until the server closes (or times out). */
async function tcpExchange(
	hostname: string,
	port: number,
	writes: Uint8Array[],
	timeoutMs = 3000
): Promise<{ closed: boolean; data: Uint8Array }> {
	const chunks: Uint8Array[] = [];
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), timeoutMs);
	const socket = await Bun.connect({
		hostname,
		port,
		socket: {
			close: () => resolve(true),
			data: (_socket, chunk) => {
				chunks.push(new Uint8Array(chunk));
			},
			error: () => resolve(true),
		},
	});
	for (const write of writes) {
		socket.write(write);
		await sleep(30);
	}
	const closed = await promise;
	clearTimeout(timer);
	socket.end();
	return { closed, data: concatBytes(chunks) };
}

/** Send one datagram and wait for the first reply (null on timeout). */
async function udpExchange(
	hostname: string,
	port: number,
	data: Uint8Array,
	timeoutMs = 400
): Promise<Uint8Array | null> {
	const { promise, resolve } = Promise.withResolvers<Uint8Array | null>();
	const client = await Bun.udpSocket({
		binaryType: "uint8array",
		socket: {
			data: (_socket, payload) => resolve(new Uint8Array(payload)),
		},
	});
	const timer = setTimeout(() => resolve(null), timeoutMs);
	client.send(data, port, hostname);
	const reply = await promise;
	clearTimeout(timer);
	client.close();
	return reply;
}

describe("waker over real sockets", () => {
	const control = new FakeControl(assignments, 5);
	/** The reply limiters' clock: real time until a test freezes it. */
	let frozenNow: number | null = null;
	const waker = new Waker({
		addresses: null,
		bindPort: () => 0,
		control,
		listenPorts: [
			{ port: 19_132, protocol: "udp" },
			{ port: 25_565, protocol: "tcp" },
			{ port: 27_015, protocol: "tcp" },
			{ port: 27_015, protocol: "udp" },
			{ port: 27_020, protocol: "udp" },
		],
		now: () => frozenNow ?? Date.now(),
		pollIntervalSeconds: 3600,
		tcpHostname: "0.0.0.0",
	});
	const javaPort = () => waker.tcpPort(25_565) as number;
	const wakesFor = (ip: string) => control.wakes.filter((w) => w.ip === ip);

	beforeAll(async () => {
		await waker.start();
	});
	afterAll(async () => {
		await waker.stop();
	});

	test("binds one UDP socket per assignment IP and port", () => {
		expect(waker.udpPort(TF2_IP, 27_015)).toBeNumber();
		expect(waker.udpPort(TF2_IP, 27_020)).toBeNumber();
		expect(waker.udpPort(BEDROCK_IP, 19_132)).toBeNumber();
		expect(waker.udpPort(JAVA_IP, 27_015)).toBeUndefined();
		expect(waker.healthy).toBe(true);
	});

	test("minecraft java: server list ping answers as sleeping, no wake", async () => {
		const pingPayload = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 42]);
		const { closed, data } = await tcpExchange(JAVA_IP, javaPort(), [
			concatBytes([
				buildHandshake(JAVA_IP, 25_565, 1),
				javaPacket(0x00, new Uint8Array()),
			]),
			javaPacket(0x01, pingPayload),
		]);
		expect(closed).toBe(true);
		const status = parseJavaPacket(data);
		const json = JSON.parse(readJavaString(status?.payload as Uint8Array));
		expect(json.description.text).toBe(WAKER_TEXT.javaMotd);
		expect(json.players.max).toBe(20);
		const pong = parseJavaPacket(data.subarray(status?.size));
		expect(pong?.id).toBe(1);
		expect([...(pong?.payload ?? [])]).toEqual([...pingPayload]);
		expect(wakesFor(JAVA_IP)).toHaveLength(0);
	});

	test("minecraft java: login disconnects and wakes once (debounced)", async () => {
		const login = concatBytes([
			buildHandshake(JAVA_IP, 25_565, 2),
			buildLoginStart("Alex"),
		]);
		const first = await tcpExchange(JAVA_IP, javaPort(), [login]);
		expect(first.closed).toBe(true);
		const reply = parseJavaPacket(first.data);
		expect(JSON.parse(readJavaString(reply?.payload as Uint8Array))).toEqual({
			text: WAKER_TEXT.javaDisconnect,
		});
		await waitFor(() => wakesFor(JAVA_IP).length === 1);
		expect(wakesFor(JAVA_IP)[0]).toMatchObject({
			gameId: "minecraft-java",
			ip: JAVA_IP,
			reason: "minecraft_login",
			username: "Alex",
		});
		// The waker re-polls after the wake and sees "waking"; a second
		// login still gets the disconnect but never POSTs again.
		await waitFor(() => waker.registry.byIp(JAVA_IP)?.state === "waking");
		const suppressed = waker.stats.wakesSuppressed;
		const second = await tcpExchange(JAVA_IP, javaPort(), [login]);
		expect(second.closed).toBe(true);
		// The wake decision is made synchronously before the waker closes the
		// connection, so by now the debounced attempt has been counted.
		expect(waker.stats.wakesSuppressed).toBe(suppressed + 1);
		expect(wakesFor(JAVA_IP)).toHaveLength(1);
	});

	test("minecraft java: disabled assignment answers but never wakes", async () => {
		const { data } = await tcpExchange(DISABLED_IP, javaPort(), [
			concatBytes([
				buildHandshake(DISABLED_IP, 25_565, 2),
				buildLoginStart("Steve"),
			]),
		]);
		const reply = parseJavaPacket(data);
		expect(readJavaString(reply?.payload as Uint8Array)).toContain(
			JAVA_DISABLED_TEXT
		);
		// Any wake would have been requested (synchronously) before the reply.
		expect(wakesFor(DISABLED_IP)).toHaveLength(0);
	});

	test("tcp to an unassigned IP or a non-game port is closed immediately", async () => {
		const unassigned = await tcpExchange(UNASSIGNED_IP, javaPort(), [
			buildHandshake("x", 25_565, 1),
		]);
		expect(unassigned.closed).toBe(true);
		expect(unassigned.data.length).toBe(0);
		const rcon = await tcpExchange(TF2_IP, waker.tcpPort(27_015) as number, []);
		expect(rcon.closed).toBe(true);
		expect(rcon.data.length).toBe(0);
		// The Java port on a TF2 IP is not served either.
		const wrongGame = await tcpExchange(TF2_IP, javaPort(), [
			buildHandshake("x", 25_565, 1),
		]);
		expect(wrongGame.closed).toBe(true);
		expect(wrongGame.data.length).toBe(0);
	});

	test("tf2: A2S_INFO challenge flow, then 'q' + echoed 'k' is rejected and wakes", async () => {
		const port = waker.udpPort(TF2_IP, 27_015) as number;
		const challengeReply = await udpExchange(TF2_IP, port, buildInfoRequest());
		const challenge = parseChallengeReply(challengeReply as Uint8Array);
		expect(challenge).toBeNumber();
		const infoReply = await udpExchange(
			TF2_IP,
			port,
			buildInfoRequest(challenge as number)
		);
		const info = parseInfoReply(infoReply as Uint8Array);
		expect(info?.name).toBe(`${WAKER_TEXT.sourceNamePrefix}Two Fort`);
		expect(info?.maxPlayers).toBe(24);
		expect(info?.port).toBe(27_015);
		expect(wakesFor(TF2_IP)).toHaveLength(0);

		const connectChallenge = parseConnectChallengeReply(
			(await udpExchange(TF2_IP, port, buildGetChallenge(777))) as Uint8Array
		);
		expect(connectChallenge?.clientChallenge).toBe(777);
		expect(wakesFor(TF2_IP)).toHaveLength(0);

		const reject = await udpExchange(
			TF2_IP,
			port,
			buildConnect(connectChallenge?.serverChallenge as number, 777)
		);
		expect(parseConnectReject(reject as Uint8Array)).toEqual({
			challenge: 777,
			reason: WAKER_TEXT.sourceReject,
		});
		await waitFor(() => wakesFor(TF2_IP).length === 1);
		expect(wakesFor(TF2_IP)[0]?.reason).toBe("source_connect");
	});

	test("sourcetv port never answers", async () => {
		const port = waker.udpPort(TF2_IP, 27_020) as number;
		expect(await udpExchange(TF2_IP, port, buildInfoRequest())).toBeNull();
	});

	test("cs2: SteamNetworkingSockets traffic wakes without a reply", async () => {
		const port = waker.udpPort(CS2_IP, 27_015) as number;
		const reply = await udpExchange(
			CS2_IP,
			port,
			buildSnsChallengeRequest(),
			200
		);
		expect(reply).toBeNull();
		await waitFor(() => wakesFor(CS2_IP).length === 1);
		expect(wakesFor(CS2_IP)[0]?.gameId).toBe("cs2");
	});

	test("bedrock: ping -> sleeping pong, open connection request -> wake", async () => {
		const port = waker.udpPort(BEDROCK_IP, 19_132) as number;
		const pong = parsePong(
			(await udpExchange(
				BEDROCK_IP,
				port,
				buildUnconnectedPing(5n, 6n)
			)) as Uint8Array
		);
		expect(pong?.time).toBe(5n);
		expect(pong?.motd.startsWith(`MCPE;${WAKER_TEXT.bedrockMotd};`)).toBe(true);
		// The GUID is stable per IP.
		const again = parsePong(
			(await udpExchange(
				BEDROCK_IP,
				port,
				buildUnconnectedPing(7n, 6n)
			)) as Uint8Array
		);
		expect(again?.serverGuid).toBe(pong?.serverGuid as bigint);
		expect(wakesFor(BEDROCK_IP)).toHaveLength(0);

		expect(
			await udpExchange(BEDROCK_IP, port, buildOpenConnectionRequest1(), 200)
		).toBeNull();
		await waitFor(() => wakesFor(BEDROCK_IP).length === 1);
		expect(wakesFor(BEDROCK_IP)[0]?.reason).toBe("raknet_connect");
	});

	test("UDP replies are rate limited per source: burst, then refill", async () => {
		const port = waker.udpPort(TF2_IP, 27_015) as number;
		let received = 0;
		const client = await Bun.udpSocket({
			binaryType: "uint8array",
			socket: {
				data: () => {
					received += 1;
				},
			},
		});
		const handled = () =>
			waker.stats.udpReplies + waker.stats.udpRepliesLimited;
		const burst = async (count: number) => {
			const start = handled();
			for (let i = 0; i < count; i += 1) {
				client.send(buildInfoRequest(), port, TF2_IP);
			}
			await waitFor(() => handled() === start + count);
		};
		try {
			// Frozen clock well past every earlier reply: the bucket is full.
			frozenNow = Date.now() + 60_000;
			const replies = waker.stats.udpReplies;
			const limited = waker.stats.udpRepliesLimited;
			await burst(60);
			expect(waker.stats.udpReplies - replies).toBe(
				UDP_REPLIES_PER_SOURCE_PER_SECOND
			);
			expect(waker.stats.udpRepliesLimited - limited).toBe(
				60 - UDP_REPLIES_PER_SOURCE_PER_SECOND
			);
			// Nothing refills while the clock stands still.
			await burst(5);
			expect(waker.stats.udpReplies - replies).toBe(
				UDP_REPLIES_PER_SOURCE_PER_SECOND
			);
			// Half a second refills half the per-second rate.
			frozenNow += 500;
			await burst(20);
			expect(waker.stats.udpReplies - replies).toBe(
				UDP_REPLIES_PER_SOURCE_PER_SECOND * 1.5
			);
			await waitFor(() => received === waker.stats.udpReplies - replies);
		} finally {
			client.close();
			// Leave the clock frozen far enough ahead that later tests have tokens.
			frozenNow = (frozenNow ?? Date.now()) + 10_000;
		}
	});

	test("assignment changes open and close sockets; failed polls keep the list", async () => {
		control.set([
			...assignments.filter((a) => a.ip !== BEDROCK_IP),
			{
				gameId: "minecraft-bedrock",
				ip: LATE_IP,
				maxPlayers: 5,
				name: "Late",
				ports: [{ port: 19_132, protocol: "udp" }],
				serverId: "late",
				state: "hibernated",
			},
		]);
		await waker.refresh();
		expect(waker.udpPort(BEDROCK_IP, 19_132)).toBeUndefined();
		const port = waker.udpPort(LATE_IP, 19_132) as number;
		expect(
			parsePong(
				(await udpExchange(
					LATE_IP,
					port,
					buildUnconnectedPing(1n, 1n)
				)) as Uint8Array
			)?.motd
		).toContain(";Late;");

		const original = control.assignments.bind(control);
		control.assignments = () => Promise.reject(new Error("control plane down"));
		await waker.refresh();
		expect(waker.healthy).toBe(false);
		expect(waker.udpPort(LATE_IP, 19_132)).toBe(port);
		control.assignments = original;
		await waker.refresh();
		expect(waker.healthy).toBe(true);
	});
});
