import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
	AgentToControlMessage,
	GameRuntimeConfig,
} from "@alchemy/shared/protocol";
import { FsSearchResultSchema } from "@alchemy/shared/file-search";
import { AGENT_CONNECT_PATH } from "@alchemy/shared/protocol";
import type { Server, ServerWebSocket, Subprocess } from "bun";
import { Client } from "ssh2";
import { tempDir, waitFor } from "./helpers";

const AGENT_DIR = resolve(import.meta.dir, "..");
const TOKEN = "test-token-0123456789abcdef0123456789";
const SERVER_ID = "srv_test";

type Rpc = Extract<AgentToControlMessage, { type: "rpc_result" }>;

class FakeControlPlane {
	readonly messages: AgentToControlMessage[] = [];
	readonly authHeaders: { auth: string | null; id: string | null }[] = [];
	socket: ServerWebSocket<unknown> | null = null;
	server: Server<unknown> | null = null;
	private readonly waiters: {
		pred: (m: AgentToControlMessage) => boolean;
		resolve: (m: AgentToControlMessage) => void;
	}[] = [];
	private seq = 0;

	start(): number {
		this.server = Bun.serve({
			fetch: (req, server) => {
				const url = new URL(req.url);
				if (url.pathname !== AGENT_CONNECT_PATH) {
					return new Response("not found", { status: 404 });
				}
				this.authHeaders.push({
					auth: req.headers.get("authorization"),
					id: req.headers.get("x-server-id"),
				});
				if (server.upgrade(req, { data: undefined })) {
					return;
				}
				return new Response("upgrade failed", { status: 400 });
			},
			hostname: "127.0.0.1",
			port: 0,
			websocket: {
				message: (_ws, data) => {
					const message = JSON.parse(String(data)) as AgentToControlMessage;
					this.messages.push(message);
					for (const waiter of [...this.waiters]) {
						if (waiter.pred(message)) {
							this.waiters.splice(this.waiters.indexOf(waiter), 1);
							waiter.resolve(message);
						}
					}
				},
				open: (ws) => {
					this.socket = ws;
				},
			},
		});
		return this.server.port as number;
	}

	waitFor<T extends AgentToControlMessage>(
		pred: (m: AgentToControlMessage) => boolean,
		timeoutMs = 15_000,
		includePast = true
	): Promise<T> {
		if (includePast) {
			const found = this.messages.find(pred);
			if (found) {
				return Promise.resolve(found as T);
			}
		}
		return new Promise((resolvePromise, reject) => {
			const timer = setTimeout(
				() => reject(new Error("timed out waiting for agent message")),
				timeoutMs
			);
			this.waiters.push({
				pred,
				resolve: (m) => {
					clearTimeout(timer);
					resolvePromise(m as T);
				},
			});
		});
	}

	send(message: unknown): void {
		this.socket?.send(
			typeof message === "string" ? message : JSON.stringify(message)
		);
	}

	async rpc(method: string, params: unknown, timeoutMs = 30_000): Promise<Rpc> {
		this.seq += 1;
		const id = `rpc_${this.seq}`;
		const result = this.waitFor<Rpc>(
			(m) => m.type === "rpc_result" && m.id === id,
			timeoutMs,
			false
		);
		this.send({ id, method, params, type: "rpc" });
		return await result;
	}

	consoleText(): string {
		return this.messages
			.flatMap((m) =>
				m.type === "event" && m.payload.event === "console"
					? m.payload.lines
					: []
			)
			.join("\n");
	}
}

function freePort(): number {
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data() {
				// Unused: only reserving a port number.
			},
		},
	});
	const { port } = listener;
	listener.stop(true);
	return port;
}

const consoleHas = (m: AgentToControlMessage, text: string) =>
	m.type === "event" &&
	m.payload.event === "console" &&
	m.payload.lines.some((l) => l.includes(text));

const isState = (state: string) => (m: AgentToControlMessage) =>
	m.type === "event" &&
	m.payload.event === "state" &&
	m.payload.state === state;

interface Env {
	agent: Subprocess;
	base: Awaited<ReturnType<typeof tempDir>>;
	cleanup: () => Promise<void>;
	cp: FakeControlPlane;
	dataDir: string;
	gamePort: number;
	marker: string;
	output: () => string;
}

const envs: Env[] = [];

async function launch(
	reuse?: Awaited<ReturnType<typeof tempDir>>
): Promise<Env> {
	const t = reuse ?? (await tempDir());
	// When the suite runs as root, file operations drop to the game's file
	// owner (1000:1000), which must be able to reach the data dir.
	await chmod(t.dir, 0o755);
	const dataDir = join(t.dir, "data");
	const cp = new FakeControlPlane();
	const cpPort = cp.start();
	const gamePort = freePort();
	const marker = `fakegame-${crypto.randomUUID()}`;
	const env: Record<string, string> = {
		AGENT_BACKUP_DIR: join(t.dir, "backups"),
		AGENT_CONTROL_PLANE_URL: `http://127.0.0.1:${cpPort}`,
		AGENT_DATA_DIR: dataDir,
		AGENT_LOG_LEVEL: "debug",
		AGENT_METADATA_URL: "",
		AGENT_PROCESS_COMMAND: `bun ${join(AGENT_DIR, "src/dev/fake-game.ts")} ${marker}`,
		AGENT_RUNTIME: "process",
		AGENT_SERVER_ID: SERVER_ID,
		AGENT_STATE_DIR: join(t.dir, "state"),
		AGENT_STATS_INTERVAL_MS: "300",
		AGENT_TOKEN: TOKEN,
		HOME: process.env.HOME ?? "/tmp",
		NO_PROXY: "*",
		PATH: process.env.PATH ?? "",
	};
	const agent = Bun.spawn(["bun", join(AGENT_DIR, "src/dev.ts")], {
		cwd: AGENT_DIR,
		env,
		stderr: "pipe",
		stdout: "pipe",
	});
	let output = "";
	const collect = async (stream: ReadableStream<Uint8Array>) => {
		for await (const chunk of stream) {
			output += new TextDecoder().decode(chunk);
		}
	};
	collect(agent.stdout as ReadableStream<Uint8Array>);
	collect(agent.stderr as ReadableStream<Uint8Array>);
	const result: Env = {
		agent,
		base: t,
		cleanup: async () => {
			if (agent.exitCode === null) {
				agent.kill("SIGKILL");
				await agent.exited;
			}
			Bun.spawnSync(["pkill", "-KILL", "-f", marker]);
			cp.server?.stop(true);
			await t.cleanup();
		},
		cp,
		dataDir,
		gamePort,
		marker,
		output: () => output,
	};
	envs.push(result);
	return result;
}

function gameConfig(gamePort: number): GameRuntimeConfig {
	return {
		autoStart: true,
		container: { capAdd: ["CHOWN"], pidsLimit: 2048 },
		cpuLimit: 1,
		dataMountPath: "/data",
		env: { FAKE_GAME_BOOT_MS: "600", FAKE_GAME_PORT: String(gamePort) },
		fileOwner: "1000:1000",
		gameId: "minecraft-java",
		image: "fake",
		memoryLimitMb: 1024,
		ports: [{ port: gamePort, protocol: "tcp", public: true }],
		query: "minecraft",
		startedPattern: String.raw`Done \([\d.]+s\)! For help, type "help"`,
		stopCommand: "stop",
	};
}

afterAll(async () => {
	for (const env of envs) {
		await env.cleanup();
	}
});

describe("agent integration (process runtime + fake game)", () => {
	test("full lifecycle over the tunnel", async () => {
		const { agent, cp, gamePort, output } = await launch();
		const hello = await cp.waitFor((m) => m.type === "hello");
		expect(hello).toMatchObject({
			publicIpv4: null,
			serverId: SERVER_ID,
			state: "stopped",
			type: "hello",
		});
		expect(hello.type === "hello" && hello.features).toEqual([
			"players",
			"extract-guard",
			"streaming-upload",
			"disk-events",
			"owned-reads",
			"hardened-runtime",
			"offsite-backups",
			"worlds",
			"sftp",
			"agent-health",
			"agent-requests",
			"prepare-shutdown",
			"crash-report",
			"fs-search",
		]);
		// Unbundled agents have no build id.
		expect(hello.type === "hello" && hello.buildId).toBeUndefined();
		// Process runtime: the egress policy cannot be checked.
		expect(hello.type === "hello" && hello.egress).toBe("unknown");
		// v6 H1: SNAT cannot be checked either.
		expect(hello.type === "hello" && hello.snat).toBe("unknown");
		expect(cp.authHeaders[0]).toEqual({
			auth: `Bearer ${TOKEN}`,
			id: SERVER_ID,
		});

		// Garbage frames must not crash the agent.
		cp.send("not json");
		cp.send({ type: "nonsense" });
		const malformed = cp.waitFor<Rpc>(
			(m) => m.type === "rpc_result" && m.id === "bad1"
		);
		cp.send({ id: "bad1", type: "rpc" });
		expect((await malformed).error?.code).toBe("invalid_params");

		// Before welcome there is no config: power.start must fail cleanly.
		const early = await cp.rpc("power.start", {});
		expect(early.ok).toBe(false);
		expect(early.error?.code).toBe("not_running");

		const config = gameConfig(gamePort);
		cp.send({ config, protocolVersion: 1, type: "welcome" });
		await cp.waitFor(isState("starting"));
		await cp.waitFor(isState("running"), 20_000);

		const invalid = await cp.rpc("console.command", { command: 5 });
		expect(invalid.error?.code).toBe("invalid_params");

		const list = await cp.rpc("console.command", { command: "list" });
		expect(list.ok).toBe(true);
		await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "console" &&
				m.payload.lines.some((l) =>
					l.includes("There are 0 of a max of 20 players online")
				)
		);

		// Players: simulated joins, the players.list RPC (console path of the
		// process runtime) and the `players` event on change.
		await cp.rpc("console.command", { command: "join Steve" });
		await cp.rpc("console.command", { command: "join Alex" });
		await cp.waitFor((m) => consoleHas(m, "Alex joined the game"));
		const players = await cp.rpc("players.list", {});
		expect(players.ok).toBe(true);
		expect(players.result).toMatchObject({
			max: 20,
			online: 2,
			players: [{ name: "Steve" }, { name: "Alex" }],
			source: "console",
			supported: true,
		});
		await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "players" &&
				m.payload.players.online === 2
		);
		// The agent's own query is not echoed to the panel console.
		expect(cp.consoleText()).not.toContain("Steve (");
		await cp.rpc("console.command", { command: "kick Alex bye" });
		await cp.waitFor((m) => consoleHas(m, "Kicked Alex: bye"));
		// The command invalidated the snapshot cache: no wait for it to expire.
		const afterKick = await cp.rpc("players.list", {});
		expect(
			(afterKick.result as { players: { name: string }[] }).players.map(
				(p) => p.name
			)
		).toEqual(["Steve"]);
		await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "players" &&
				m.payload.players.online === 1
		);

		const files = await cp.rpc("fs.list", { path: "" });
		expect(files.ok).toBe(true);
		const { entries } = files.result as {
			entries: { name: string; type: string; editable: boolean }[];
		};
		expect(entries[0]?.type).toBe("directory");
		expect(entries.find((e) => e.name === "server.properties")?.editable).toBe(
			true
		);
		expect(entries.find((e) => e.name === "world")?.type).toBe("directory");

		// v7 P7: fs.search over the tunnel (as the game's file owner).
		const search = await cp.rpc("fs.search", {
			content: "motd",
			name: "*.properties",
		});
		expect(search.ok).toBe(true);
		const found = FsSearchResultSchema.parse(search.result);
		expect(found.truncated).toBe(false);
		expect(found.matches).toContainEqual(
			expect.objectContaining({ path: "/server.properties" })
		);
		expect(found.matches.every((match) => match.line !== undefined)).toBe(
			true
		);

		const level = await cp.rpc("fs.stat", { path: "world/level.dat" });
		expect((level.result as { editable: boolean }).editable).toBe(false);

		const escaped = await cp.rpc("fs.readText", { path: "../../etc/passwd" });
		expect(escaped.error?.code).toBe("invalid_path");

		const write = await cp.rpc("fs.writeText", {
			content: "hello\n",
			path: "notes/readme.txt",
		});
		expect(write.ok).toBe(true);
		const read = await cp.rpc("fs.readText", { path: "notes/readme.txt" });
		expect(read.result).toEqual({ content: "hello\n", size: 6 });

		// Stats include players from the Server List Ping against the fake game.
		const stats = await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "stats" &&
				m.payload.stats.players !== null,
			10_000
		);
		const ping =
			stats.type === "event" && stats.payload.event === "stats"
				? stats.payload.stats.players
				: null;
		expect(ping?.max).toBe(20);
		// The first sample can land before or after Steve joined (Alex was
		// kicked again before any later assertion).
		expect([0, 1, 2]).toContain(ping?.online ?? -1);

		const history = await cp.rpc("console.history", { lines: 1000 });
		expect((history.result as { lines: string[] }).lines.join("\n")).toContain(
			"For help, type"
		);

		const status = await cp.rpc("status.get", {});
		expect(status.result).toMatchObject({ state: "running" });

		const stop = await cp.rpc("power.stop", {});
		expect(stop.ok).toBe(true);
		await cp.waitFor(isState("stopped"));
		expect(cp.consoleText()).toContain("All dimensions are saved");

		const notRunning = await cp.rpc("console.command", { command: "list" });
		expect(notRunning.error?.code).toBe("not_running");

		cp.send({ ts: 123, type: "ping" });
		await cp.waitFor((m) => m.type === "pong" && m.ts === 123);

		// Graceful exit on SIGTERM.
		agent.kill("SIGTERM");
		expect(await agent.exited).toBe(0);
		expect(output()).not.toContain(TOKEN);
	}, 60_000);

	test("backups, reconnect, crash restart and SIGTERM while running", async () => {
		const first = await launch();
		const { agent, cp, dataDir, gamePort, marker, output } = first;
		await cp.waitFor((m) => m.type === "hello");
		cp.send({
			config: gameConfig(gamePort),
			protocolVersion: 1,
			type: "welcome",
		});
		await cp.waitFor(isState("running"), 20_000);

		// Upload a file through the chunk protocol.
		const begin = await cp.rpc("fs.uploadBegin", {
			path: "plugins/hello.txt",
			size: 5,
		});
		const { uploadId } = begin.result as { uploadId: string };
		await cp.rpc("fs.uploadChunk", {
			data: Buffer.from("hello").toString("base64"),
			offset: 0,
			uploadId,
		});
		expect((await cp.rpc("fs.uploadEnd", { uploadId })).ok).toBe(true);
		expect(await Bun.file(join(dataDir, "plugins/hello.txt")).text()).toBe(
			"hello"
		);

		// Streaming upload (size unknown up front, final size on end).
		const streamBegin = await cp.rpc("fs.uploadBegin", {
			path: "plugins/stream.txt",
			size: 1024,
			streaming: true,
		});
		const streamId = (streamBegin.result as { uploadId: string }).uploadId;
		await cp.rpc("fs.uploadChunk", {
			data: Buffer.from("streamed").toString("base64"),
			offset: 0,
			uploadId: streamId,
		});
		const noSize = await cp.rpc("fs.uploadEnd", { uploadId: streamId });
		expect(noSize.error?.code).toBe("invalid_params");
		expect(
			(await cp.rpc("fs.uploadEnd", { size: 8, uploadId: streamId })).ok
		).toBe(true);
		expect(await Bun.file(join(dataDir, "plugins/stream.txt")).text()).toBe(
			"streamed"
		);

		// Backup while running (save-off / save-all / save-on dance).
		const created = await cp.rpc("backup.create", { name: "first" });
		expect(created.error).toBeUndefined();
		expect(created.ok).toBe(true);
		const backupId = (created.result as { id: string }).id;
		await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "backup" &&
				m.payload.backup.id === backupId &&
				m.payload.backup.status === "ready",
			20_000
		);
		await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "console" &&
				m.payload.lines.some((l) =>
					l.includes("Automatic saving is now enabled")
				)
		);
		expect(cp.consoleText()).toContain("Saved the game");

		await cp.rpc("fs.writeText", {
			content: "changed",
			path: "plugins/hello.txt",
		});
		await cp.rpc("fs.writeText", { content: "new", path: "after-backup.txt" });
		const runningBeforeRestore = cp.messages.filter(isState("running")).length;
		const restored = await cp.rpc("backup.restore", { id: backupId }, 40_000);
		expect(restored.ok).toBe(true);
		expect(await Bun.file(join(dataDir, "plugins/hello.txt")).text()).toBe(
			"hello"
		);
		expect(await Bun.file(join(dataDir, "after-backup.txt")).exists()).toBe(
			false
		);
		const listed = await cp.rpc("backup.list", {});
		expect(
			(listed.result as { backups: { status: string }[] }).backups.map(
				(b) => b.status
			)
		).toEqual(["ready"]);
		// The restore restarts the game: wait for that run to be up (not an
		// earlier `running`), or the simulated crash below lands in `starting`.
		await cp.waitFor(
			(m) =>
				isState("running")(m) &&
				cp.messages.filter(isState("running")).length > runningBeforeRestore,
			20_000
		);

		// Tunnel drop -> agent reconnects and says hello again.
		const hellos = cp.messages.filter((m) => m.type === "hello").length;
		cp.socket?.close(1012, "restart");
		await cp.waitFor(
			(m) =>
				m.type === "hello" &&
				cp.messages.filter((x) => x.type === "hello").length > hellos,
			10_000,
			false
		);
		cp.send({
			config: gameConfig(gamePort),
			protocolVersion: 1,
			type: "welcome",
		});

		// Simulated crash -> crashed -> automatic restart -> running.
		// v7 P1: a fresh crash report is attached to the crashed state event.
		await mkdir(join(dataDir, "crash-reports"), { recursive: true });
		await writeFile(
			join(dataDir, "crash-reports", "crash-2026-10-25_12.00.00-server.txt"),
			"---- Minecraft Crash Report ----\njava.lang.OutOfMemoryError: Java heap space\n"
		);
		const runningCount = cp.messages.filter(isState("running")).length;
		Bun.spawnSync(["pkill", "-KILL", "-f", marker]);
		const crashed = await cp.waitFor(isState("crashed"), 10_000);
		expect(
			crashed.type === "event" &&
				crashed.payload.event === "state" &&
				crashed.payload.crashReport
		).toEqual({
			excerpt:
				"---- Minecraft Crash Report ----\njava.lang.OutOfMemoryError: Java heap space\n",
			path: "crash-reports/crash-2026-10-25_12.00.00-server.txt",
			truncated: false,
		});
		await cp.waitFor(
			(m) =>
				isState("running")(m) &&
				cp.messages.filter(isState("running")).length > runningCount,
			20_000,
			false
		);

		// SIGTERM while running stops the game with its stop command, then exits 0.
		agent.kill("SIGTERM");
		expect(await agent.exited).toBe(0);
		expect(cp.consoleText()).toContain("Stopping the server");
		const leftovers = Bun.spawnSync(["pgrep", "-f", marker]);
		expect(leftovers.stdout.toString().trim()).toBe("");
		expect(output()).not.toContain(TOKEN);

		// "Reboot": a fresh agent with the same state dir autostarts the game from
		// the persisted config before any welcome arrives.
		const rebooted = await launch(first.base);
		await rebooted.cp.waitFor((m) => m.type === "hello");
		let state = "";
		await waitFor(
			async () => {
				const status = await rebooted.cp.rpc("status.get", {});
				({ state } = status.result as { state: string });
				return state === "running";
			},
			{ intervalMs: 100, timeoutMs: 20_000 }
		);
		expect(state).toBe("running");
		// Events are held until the control plane has welcomed the agent (it
		// drops events before that), then the buffered ones are flushed.
		expect(rebooted.cp.messages.some((m) => m.type === "event")).toBe(false);
		rebooted.cp.send({
			config: gameConfig(gamePort),
			protocolVersion: 1,
			type: "welcome",
		});
		await rebooted.cp.waitFor(isState("running"), 20_000);
		rebooted.agent.kill("SIGTERM");
		expect(await rebooted.agent.exited).toBe(0);
	}, 60_000);

	test("v4: control features, health, SFTP through agent requests, worlds", async () => {
		const { cp, gamePort } = await launch();
		await cp.waitFor((m) => m.type === "hello");
		const sftpPort = freePort();
		cp.send({
			config: {
				...gameConfig(gamePort),
				autoStart: false,
				sftp: { enabled: true, port: sftpPort },
			},
			controlFeatures: ["agent-requests"],
			protocolVersion: 1,
			type: "welcome",
		});
		const health = await cp.waitFor(
			(m) =>
				m.type === "event" &&
				m.payload.event === "health" &&
				m.payload.sftp?.listening === true
		);
		expect(health.type === "event" && health.payload).toMatchObject({
			egress: "unknown",
			event: "health",
			sftp: { listening: true, port: sftpPort, sessions: 0 },
		});

		const client = new Client();
		const ready = new Promise<void>((resolveReady, reject) => {
			client.on("ready", () => resolveReady()).on("error", reject);
		});
		client.connect({
			host: "127.0.0.1",
			hostVerifier: () => true,
			password: "secret-password",
			port: sftpPort,
			username: "k7m2x9qa.mc-test",
		});
		const request = await cp.waitFor(
			(m) => m.type === "request" && m.method === "sftp.auth"
		);
		expect(request.type === "request" && request.params).toEqual({
			password: "secret-password",
			remoteIp: "127.0.0.1",
			username: "k7m2x9qa.mc-test",
		});
		cp.send({
			id: request.type === "request" ? request.id : "",
			ok: true,
			result: {
				maxSessionSeconds: 600,
				ok: true,
				permissions: { read: true, write: false },
				userId: "usr_1",
			},
			type: "response",
		});
		await ready;
		const status = await cp.rpc("sftp.status", {});
		expect(status.result).toMatchObject({ listening: true, sessions: 1 });
		const closed = new Promise<void>((resolveClosed) =>
			client.on("close", () => resolveClosed())
		);
		const revoked = await cp.rpc("sftp.revoke", { userIds: ["usr_1"] });
		expect(revoked.result).toEqual({ closed: 1 });
		await closed;

		const worlds = await cp.rpc("world.list", {});
		expect(worlds.ok).toBe(true);
		expect(worlds.result).toMatchObject({ active: null, worlds: [] });

		// Disabling SFTP stops the listener.
		cp.send({
			id: "apply1",
			method: "config.apply",
			params: { config: { ...gameConfig(gamePort), autoStart: false } },
			type: "rpc",
		});
		await cp.waitFor((m) => m.type === "rpc_result" && m.id === "apply1");
		const after = await cp.rpc("sftp.status", {});
		expect(after.result).toMatchObject({ listening: false });
	}, 60_000);

	test("v6: prepareShutdown stops the game, refuses mutations and cancels", async () => {
		const { cp, gamePort } = await launch();
		await cp.waitFor((m) => m.type === "hello");
		cp.send({
			config: gameConfig(gamePort),
			protocolVersion: 1,
			type: "welcome",
		});
		await cp.waitFor(isState("running"), 20_000);

		const prepared = await cp.rpc(
			"host.prepareShutdown",
			{ reason: "hibernate" },
			60_000
		);
		expect(prepared.ok).toBe(true);
		// Process runtime: stopped and synced, never unmounted.
		expect(prepared.result).toMatchObject({
			ok: true,
			stoppedGame: true,
			synced: true,
			unmounted: false,
		});
		await cp.waitFor(isState("stopped"));
		expect(cp.consoleText()).toContain("Stopping server...");

		for (const [method, params] of [
			["power.start", {}],
			["console.command", { command: "list" }],
			["fs.writeText", { content: "x", path: "late.txt" }],
			["backup.list", {}],
		] as const) {
			const refused = await cp.rpc(method, params);
			expect(refused.error?.code).toBe("busy");
		}
		expect((await cp.rpc("status.get", {})).result).toMatchObject({
			state: "stopped",
		});
		expect((await cp.rpc("fs.list", { path: "" })).ok).toBe(true);

		// Idempotent: the same shape again, the game still counted as stopped.
		const again = await cp.rpc("host.prepareShutdown", {
			reason: "hibernate",
			unmount: false,
		});
		expect(again.result).toMatchObject({
			ok: true,
			stoppedGame: true,
			unmounted: false,
		});

		const cancelled = await cp.rpc("host.cancelShutdown", {});
		expect(cancelled.result).toEqual({ ok: true, remounted: false });
		// The game stays stopped until the control plane starts it.
		expect((await cp.rpc("status.get", {})).result).toMatchObject({
			state: "stopped",
		});
		const written = await cp.rpc("fs.writeText", {
			content: "x",
			path: "late.txt",
		});
		expect(written.ok).toBe(true);
		const started = await cp.rpc("power.start", {});
		expect(started.ok).toBe(true);
		await cp.waitFor(isState("running"), 20_000, false);
	}, 90_000);
});
