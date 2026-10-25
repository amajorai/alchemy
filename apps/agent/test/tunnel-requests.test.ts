import { afterEach, describe, expect, jest, test } from "bun:test";
import type {
	AgentToControlMessage,
	GameRuntimeConfig,
} from "@alchemy/shared/protocol";
import {
	AGENT_CONNECT_PATH,
	AGENT_MAX_PENDING_REQUESTS,
} from "@alchemy/shared/protocol";
import type { Server, ServerWebSocket } from "bun";
import { checkEgress, HealthReporter } from "../src/health";
import { Tunnel } from "../src/tunnel";

const CONFIG: GameRuntimeConfig = {
	autoStart: false,
	container: { capAdd: [], pidsLimit: 2048 },
	cpuLimit: 1,
	dataMountPath: "/data",
	env: {},
	fileOwner: "1000:1000",
	gameId: "minecraft-java",
	image: "x",
	memoryLimitMb: 1024,
	ports: [],
	query: "none",
	startedPattern: "",
	stopCommand: "stop",
};

const AUTH = { password: "pw", remoteIp: "203.0.113.9", username: "u.slug" };

interface Harness {
	frames: AgentToControlMessage[];
	server: Server<unknown>;
	socket: () => ServerWebSocket<unknown> | null;
	tunnel: Tunnel;
	welcomed: Promise<void>;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) {
		fn();
	}
});

/** A control plane that welcomes the agent with `controlFeatures`. */
function harness(
	controlFeatures: string[] | undefined,
	answer?: (
		frame: Extract<AgentToControlMessage, { type: "request" }>
	) => object | null
): Harness {
	const frames: AgentToControlMessage[] = [];
	let socket: ServerWebSocket<unknown> | null = null;
	let markWelcomed: () => void = () => undefined;
	const welcomed = new Promise<void>((resolve) => {
		markWelcomed = resolve;
	});
	const server = Bun.serve({
		fetch: (req, srv) =>
			srv.upgrade(req, { data: undefined })
				? undefined
				: new Response("no", { status: 400 }),
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			message: (ws, data) => {
				const frame = JSON.parse(String(data)) as AgentToControlMessage;
				frames.push(frame);
				if (frame.type === "hello") {
					ws.send(
						JSON.stringify({
							config: CONFIG,
							...(controlFeatures ? { controlFeatures } : {}),
							protocolVersion: 1,
							type: "welcome",
						})
					);
				}
				if (frame.type === "request" && answer) {
					const reply = answer(frame);
					if (reply) {
						ws.send(
							JSON.stringify({ id: frame.id, type: "response", ...reply })
						);
					}
				}
			},
			open: (ws) => {
				socket = ws;
			},
		},
	});
	const tunnel: Tunnel = new Tunnel({
		buildHello: async () => ({
			agentVersion: "test",
			hostname: "h",
			protocolVersion: 1,
			publicIpv4: null,
			publicIpv6: null,
			serverId: "srv",
			state: "stopped",
			type: "hello",
		}),
		onMessage: (message) => {
			if (message.type === "welcome") {
				tunnel.markHealthy();
				markWelcomed();
			}
		},
		requestTimeoutMs: 300,
		serverId: "srv",
		token: "token-123456789",
		url: `ws://127.0.0.1:${server.port}${AGENT_CONNECT_PATH}`,
	});
	tunnel.start();
	cleanups.push(() => {
		tunnel.stop();
		server.stop(true);
	});
	return { frames, server, socket: () => socket, tunnel, welcomed };
}

describe("agent requests", () => {
	test("are never sent to a control plane without agent-requests", async () => {
		const h = harness(undefined);
		await h.welcomed;
		expect(h.tunnel.supportsRequests).toBe(false);
		await expect(h.tunnel.request("sftp.auth", AUTH)).rejects.toMatchObject({
			code: "unsupported",
		});
		expect(h.frames.some((frame) => frame.type === "request")).toBe(false);
	});

	test("round-trip and validate the response", async () => {
		const h = harness(["agent-requests"], () => ({
			ok: true,
			result: {
				maxSessionSeconds: 3600,
				ok: true,
				permissions: { read: true, write: false },
				userId: "usr_1",
			},
		}));
		await h.welcomed;
		expect(h.tunnel.supportsRequests).toBe(true);
		const result = await h.tunnel.request("sftp.auth", AUTH);
		expect(result).toEqual({
			maxSessionSeconds: 3600,
			ok: true,
			permissions: { read: true, write: false },
			userId: "usr_1",
		});
		const sent = h.frames.find((frame) => frame.type === "request");
		expect(sent).toMatchObject({
			method: "sftp.auth",
			params: AUTH,
			type: "request",
		});
	});

	test("surface control-plane errors and malformed results", async () => {
		let calls = 0;
		const h = harness(["agent-requests"], () => {
			calls += 1;
			return calls === 1
				? { error: { code: "busy", message: "slow down" }, ok: false }
				: { ok: true, result: { nonsense: true } };
		});
		await h.welcomed;
		await expect(h.tunnel.request("sftp.auth", AUTH)).rejects.toMatchObject({
			code: "busy",
			message: "slow down",
		});
		await expect(h.tunnel.request("sftp.auth", AUTH)).rejects.toMatchObject({
			code: "internal",
		});
	});

	test("time out, cap the pending count and fail on disconnect", async () => {
		const h = harness(["agent-requests"], () => null);
		await h.welcomed;
		await expect(h.tunnel.request("sftp.auth", AUTH)).rejects.toMatchObject({
			code: "timeout",
		});
		const pending = Array.from({ length: AGENT_MAX_PENDING_REQUESTS }, () =>
			h.tunnel.request("sftp.auth", AUTH).catch((error: unknown) => error)
		);
		await expect(h.tunnel.request("sftp.auth", AUTH)).rejects.toMatchObject({
			code: "busy",
		});
		h.socket()?.close(1001, "bye");
		const errors = await Promise.all(pending);
		expect(
			errors.every(
				(error) => (error as { code?: string }).code === "agent_offline"
			)
		).toBe(true);
		expect(h.tunnel.pendingRequests).toBe(0);
		expect(h.tunnel.supportsRequests).toBe(false);
	});
});

describe("egress check", () => {
	const ok = { code: 0, stderr: "", stdout: "", timedOut: false };
	const failed = { code: 1, stderr: "", stdout: "", timedOut: false };

	test("active only when the chain and the bridge jump exist", async () => {
		const calls: string[][] = [];
		const status = await checkEgress({
			root: true,
			run: (args) => {
				calls.push(args);
				return Promise.resolve(
					args[0] === "docker" ? { ...ok, stdout: "alchemy0\n" } : ok
				);
			},
			runtime: "docker",
		});
		expect(status).toBe("active");
		expect(calls.at(-1)).toEqual([
			"iptables",
			"-w",
			"-C",
			"DOCKER-USER",
			"-i",
			"alchemy0",
			"-j",
			"ALCHEMY-EGRESS",
		]);
	});

	test("missing when the chain or the jump is absent", async () => {
		expect(
			await checkEgress({
				root: true,
				run: async (args) => (args[0] === "iptables" ? failed : ok),
				runtime: "docker",
			})
		).toBe("missing");
		expect(
			await checkEgress({
				root: true,
				run: async (args) => (args.includes("-C") ? failed : ok),
				runtime: "docker",
			})
		).toBe("missing");
	});

	test("unknown for the process runtime, without root or iptables", async () => {
		expect(await checkEgress({ root: true, runtime: "process" })).toBe(
			"unknown"
		);
		expect(await checkEgress({ root: false, runtime: "docker" })).toBe(
			"unknown"
		);
		expect(
			await checkEgress({
				root: true,
				run: () => Promise.reject(new Error("ENOENT")),
				runtime: "docker",
			})
		).toBe("unknown");
	});
});

describe("health events", () => {
	test("are coalesced to one per window and only sent on change", async () => {
		// Fake timers (Date.now included): the debounce window passes instantly.
		jest.useFakeTimers();
		cleanups.push(() => jest.useRealTimers());
		const sent: unknown[] = [];
		let egress: "active" | "missing" = "active";
		const reporter = new HealthReporter({
			egress: async () => egress,
			emit: (event) => sent.push(event),
			minIntervalMs: 150,
			sftp: () => null,
		});
		await reporter.checkNow();
		reporter.announce();
		expect(sent).toEqual([{ egress: "active", event: "health", sftp: null }]);
		reporter.changed();
		expect(sent).toHaveLength(1);
		egress = "missing";
		await reporter.checkNow();
		reporter.changed();
		reporter.changed();
		expect(sent).toHaveLength(1);
		jest.advanceTimersByTime(149);
		await Promise.resolve();
		expect(sent).toHaveLength(1);
		jest.advanceTimersByTime(1);
		await Promise.resolve();
		expect(sent).toEqual([
			{ egress: "active", event: "health", sftp: null },
			{ egress: "missing", event: "health", sftp: null },
		]);
		reporter.stop();
	});
});
