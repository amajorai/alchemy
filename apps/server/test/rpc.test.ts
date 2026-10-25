import { describe, expect, jest, test } from "bun:test";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";

import { type AgentSocket, CLOSE_REPLACED, TunnelHub } from "../src/tunnel/hub";
import { RpcClient, RpcError } from "../src/tunnel/rpc";
import { waitFor } from "./helpers/wait";

class FakeSocket implements AgentSocket {
	sent: Record<string, unknown>[] = [];
	closed: { code?: number; reason?: string } | null = null;
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close(code?: number, reason?: string) {
		this.closed = { code, reason };
	}
	lastRpc() {
		const rpcs = this.sent.filter((m) => m.type === "rpc");
		return rpcs.at(-1) as { id: string; method: string; params: unknown };
	}
}

const CONFIG: GameRuntimeConfig = {
	autoStart: true,
	container: { capAdd: ["CHOWN"], pidsLimit: 2048 },
	cpuLimit: 2,
	dataMountPath: "/data",
	env: {},
	fileOwner: "1000:1000",
	gameId: "minecraft-java",
	image: "itzg/minecraft-server:latest",
	memoryLimitMb: 1024,
	ports: [{ port: 25_565, protocol: "tcp", public: true }],
	query: "minecraft",
	startedPattern: "Done",
	stopCommand: "stop",
};

describe("RpcClient", () => {
	test("correlates out-of-order results by id and validates params/results", async () => {
		const socket = new FakeSocket();
		const rpc = new RpcClient(socket, "t");
		const history = rpc.call("console.history", { lines: 10 });
		const list = rpc.call("fs.list", { path: "" });
		const [first, second] = socket.sent as {
			id: string;
			method: string;
			params: Record<string, unknown>;
		}[];
		expect(first?.method).toBe("console.history");
		expect(second?.params).toEqual({ path: "" });
		rpc.handleResult({
			id: second?.id ?? "",
			ok: true,
			result: { entries: [] },
		});
		rpc.handleResult({
			id: first?.id ?? "",
			ok: true,
			result: { lines: ["a", "b"] },
		});
		expect(await history).toEqual({ lines: ["a", "b"] });
		expect(await list).toEqual({ entries: [] });
		expect(rpc.pendingCount).toBe(0);
		expect(rpc.handleResult({ id: "unknown", ok: true })).toBe(false);
	});

	test("applies schema defaults before sending", async () => {
		const socket = new FakeSocket();
		const rpc = new RpcClient(socket);
		const pending = rpc.call("game.reinstall", {} as never);
		expect(socket.lastRpc().params).toEqual({ wipeData: false });
		rpc.handleResult({
			id: socket.lastRpc().id,
			ok: true,
			result: { ok: true },
		});
		await pending;
	});

	test("rejects invalid params without sending", async () => {
		const socket = new FakeSocket();
		const rpc = new RpcClient(socket);
		await expect(
			rpc.call("fs.chmod", { mode: "999", path: "x" })
		).rejects.toMatchObject({ code: "invalid_params" });
		expect(socket.sent).toHaveLength(0);
	});

	test("maps agent errors and invalid results", async () => {
		const socket = new FakeSocket();
		const rpc = new RpcClient(socket);
		const a = rpc.call("fs.readText", { path: "missing" });
		rpc.handleResult({
			error: { code: "not_found", message: "nope" },
			id: socket.lastRpc().id,
			ok: false,
		});
		await expect(a).rejects.toMatchObject({
			code: "not_found",
			message: "nope",
		});
		const b = rpc.call("fs.readText", { path: "x" });
		rpc.handleResult({
			id: socket.lastRpc().id,
			ok: true,
			result: { wrong: true },
		});
		await expect(b).rejects.toMatchObject({ code: "internal" });
	});

	test("times out and ignores late results", async () => {
		const socket = new FakeSocket();
		const rpc = new RpcClient(socket);
		const call = rpc.call("power.start", {}, { timeoutMs: 20 });
		const { id } = socket.lastRpc();
		await expect(call).rejects.toBeInstanceOf(RpcError);
		await expect(call).rejects.toMatchObject({ code: "timeout" });
		expect(rpc.handleResult({ id, ok: true, result: { ok: true } })).toBe(
			false
		);
	});

	test("close rejects in-flight and future calls with agent_offline", async () => {
		const socket = new FakeSocket();
		const rpc = new RpcClient(socket);
		const call = rpc.call("power.stop", {});
		rpc.close();
		await expect(call).rejects.toMatchObject({ code: "agent_offline" });
		await expect(rpc.call("power.start", {})).rejects.toMatchObject({
			code: "agent_offline",
		});
	});
});

describe("TunnelHub", () => {
	const hello = (serverId: string) =>
		JSON.stringify({
			agentVersion: "test",
			hostname: "vm",
			protocolVersion: 1,
			publicIpv4: "1.2.3.4",
			publicIpv6: null,
			serverId,
			state: "stopped",
			type: "hello",
		});

	function makeHub() {
		const events: string[] = [];
		const hub = new TunnelHub(
			{
				onDisconnect: (id, reason) => {
					events.push(`disconnect:${id}:${reason}`);
				},
				onEvent: (id, event) => {
					events.push(`event:${id}:${event.event}`);
				},
				onHello: (id) => Promise.resolve(id === "rejected" ? null : CONFIG),
			},
			{ heartbeatMs: 10, maxMissedBeats: 3 }
		);
		return { events, hub };
	}

	test("hello -> welcome, then RPC; offline before hello", async () => {
		const { hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await expect(hub.call("s1", "power.start", {})).rejects.toMatchObject({
			code: "agent_offline",
		});
		const waiting = hub.waitForConnection("s1", 1000);
		await hub.handleMessage(conn, hello("s1"));
		expect(await waiting).toBe(true);
		expect(socket.sent[0]).toMatchObject({
			config: CONFIG,
			protocolVersion: 1,
			type: "welcome",
		});
		const call = hub.call("s1", "power.start", {});
		await hub.handleMessage(
			conn,
			JSON.stringify({
				id: socket.lastRpc().id,
				ok: true,
				result: { ok: true },
				type: "rpc_result",
			})
		);
		expect(await call).toEqual({ ok: true });
	});

	test("rejects hello for unknown servers and mismatched ids", async () => {
		const { hub } = makeHub();
		const a = new FakeSocket();
		await hub.handleMessage(
			hub.attach("rejected", a, { usedNextToken: false }),
			hello("rejected")
		);
		expect(a.closed?.code).toBe(4003);
		const b = new FakeSocket();
		await hub.handleMessage(
			hub.attach("s2", b, { usedNextToken: false }),
			hello("other")
		);
		expect(b.closed?.code).toBe(4003);
		expect(hub.isConnected("s2")).toBe(false);
	});

	test("a new connection replaces the old one", async () => {
		const { events, hub } = makeHub();
		const first = new FakeSocket();
		const c1 = hub.attach("s3", first, { usedNextToken: false });
		await hub.handleMessage(c1, hello("s3"));
		const pending = hub.call("s3", "power.stop", {});
		const second = new FakeSocket();
		const c2 = hub.attach("s3", second, { usedNextToken: true });
		expect(first.closed?.code).toBe(CLOSE_REPLACED);
		await expect(pending).rejects.toMatchObject({ code: "agent_offline" });
		await hub.handleClose(c1);
		expect(events.filter((e) => e.startsWith("disconnect"))).toHaveLength(0);
		await hub.handleMessage(c2, hello("s3"));
		expect(hub.isConnected("s3")).toBe(true);
		await hub.handleMessage(
			c2,
			JSON.stringify({
				payload: { event: "idle", idleSeconds: 60 },
				ts: 1,
				type: "event",
			})
		);
		expect(events).toContain("event:s3:idle");
	});

	test("events sent before welcome are replayed in order after hello", async () => {
		const { events, hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s6", socket, { usedNextToken: false });
		const event = (idleSeconds: number) =>
			JSON.stringify({
				payload: { event: "idle", idleSeconds },
				ts: idleSeconds,
				type: "event",
			});
		// The agent drains its offline buffer right after hello, before welcome.
		const helloDone = hub.handleMessage(conn, hello("s6"));
		await hub.handleMessage(conn, event(1));
		await hub.handleMessage(conn, event(2));
		await helloDone;
		await hub.handleMessage(conn, event(3));
		expect(events.filter((e) => e === "event:s6:idle")).toHaveLength(3);
	});

	test("drops agents after missed heartbeats", async () => {
		const { events, hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s4", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s4"));
		hub.start();
		await waitFor(
			() =>
				socket.closed !== null &&
				events.some((e) => e.startsWith("disconnect:s4")),
			{ message: "the heartbeat to close the tunnel" }
		);
		hub.stop();
		expect(socket.sent.some((m) => m.type === "ping")).toBe(true);
		expect(socket.closed?.code).toBe(4001);
		expect(hub.isConnected("s4")).toBe(false);
		expect(events.some((e) => e.startsWith("disconnect:s4"))).toBe(true);
	});

	test("pongs keep the tunnel alive", async () => {
		const { hub } = makeHub();
		const socket = new FakeSocket();
		const conn = hub.attach("s5", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello("s5"));
		// v7 M9: fake timers drive 8 heartbeats (10 ms each) deterministically.
		jest.useFakeTimers();
		try {
			hub.start();
			for (let i = 0; i < 8; i += 1) {
				jest.advanceTimersByTime(10);
				await hub.handleMessage(
					conn,
					JSON.stringify({ ts: Date.now(), type: "pong" })
				);
			}
			expect(socket.closed).toBeNull();
			hub.stop();
		} finally {
			jest.useRealTimers();
		}
		expect(socket.closed?.code).toBe(1001); // closed by hub.stop(), not by heartbeat
	});
});
