import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MINECRAFT_EULA } from "@alchemy/shared/games";
import {
	type AgentEvent,
	type GameRuntimeConfig,
	GameRuntimeConfigSchema,
} from "@alchemy/shared/protocol";
import { parseAgentConfig } from "../src/config";
import {
	EULA_NOT_ACCEPTED_REASON,
	eulaAcceptedInEnv,
	exitedForEula,
	isEulaRefusalLine,
} from "../src/eula";
import { GameManager } from "../src/game";
import {
	DockerDriver,
	isPullRateLimited,
	PULL_RATE_LIMIT_RETRY_DELAYS_MS,
} from "../src/runtime/docker";
import type {
	GameHandle,
	LineSink,
	RuntimeDriver,
	RuntimeUsage,
} from "../src/runtime/types";
import { ZERO_USAGE } from "../src/runtime/types";
import { tempDir } from "./helpers";

const ITZG_REFUSAL =
	"Please accept the Minecraft EULA at https://account.mojang.com/documents/minecraft_eula by adding the following immediately after 'docker run': -e EULA=TRUE";
const VANILLA_REFUSAL =
	"[Server thread/INFO]: You need to agree to the EULA in order to run the server. Go to eula.txt for more info.";

function runtimeConfig(
	overrides: Partial<GameRuntimeConfig> = {}
): GameRuntimeConfig {
	return GameRuntimeConfigSchema.parse({
		autoStart: true,
		cpuLimit: 2,
		dataMountPath: "/data",
		env: {},
		fileOwner: "1000:1000",
		gameId: "minecraft-java",
		image: "itzg/minecraft-server:latest",
		memoryLimitMb: 4096,
		ports: [{ port: 25_565, protocol: "tcp" }],
		query: "minecraft",
		startedPattern: "Done",
		stopCommand: "stop",
		...overrides,
	});
}

const ACCEPTED_ENV = { [MINECRAFT_EULA.envKey]: MINECRAFT_EULA.envValue };

async function waitFor(
	predicate: () => boolean,
	timeoutMs = 3000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for the condition");
		}
		await Bun.sleep(5);
	}
}

/** A scripted game run: console lines, then (optionally) an exit code. */
interface ScriptedRun {
	exitCode?: number;
	lines: string[];
}

/** A runtime whose runs follow `script`; a run without `exitCode` keeps running. */
class FakeDriver implements RuntimeDriver {
	readonly kind = "process" as const;
	launches: GameRuntimeConfig[] = [];
	private readonly script: (config: GameRuntimeConfig) => ScriptedRun;
	private readonly pid: number | null;
	private readonly resolvedHostPid: number | null;
	private running: { resolve: (code: number | null) => void } | null = null;

	constructor(options: {
		hostPid?: number | null;
		pid?: number | null;
		script: (config: GameRuntimeConfig) => ScriptedRun;
	}) {
		this.script = options.script;
		this.pid = options.pid ?? null;
		this.resolvedHostPid = options.hostPid ?? null;
	}

	attach(): Promise<GameHandle | null> {
		return Promise.resolve(null);
	}

	exec(): Promise<never> {
		return Promise.reject(new Error("unsupported"));
	}

	hostPid(): Promise<number | null> {
		return Promise.resolve(this.resolvedHostPid);
	}

	install(): Promise<void> {
		return Promise.resolve();
	}

	launch(config: GameRuntimeConfig, onLine: LineSink): Promise<GameHandle> {
		this.launches.push(config);
		const run = this.script(config);
		let resolveExit: (code: number | null) => void = () => undefined;
		const exited = new Promise<number | null>((resolve) => {
			resolveExit = resolve;
		});
		this.running = { resolve: resolveExit };
		setTimeout(() => {
			for (const line of run.lines) {
				onLine(line);
			}
			if (run.exitCode !== undefined) {
				resolveExit(run.exitCode);
			}
		}, 5);
		const stop = () => {
			resolveExit(0);
			return Promise.resolve();
		};
		return Promise.resolve({
			exited,
			kill: stop,
			pid: this.pid,
			terminate: stop,
			write: (line: string) => {
				if (line === "stop") {
					resolveExit(0);
				}
				return Promise.resolve();
			},
		});
	}

	/** Make the running game exit unexpectedly. */
	crash(code = 137): void {
		this.running?.resolve(code);
	}

	remove(): Promise<void> {
		return Promise.resolve();
	}

	usage(): Promise<RuntimeUsage> {
		return Promise.resolve(ZERO_USAGE);
	}
}

/** A minecraft run: refuses without the EULA env, otherwise boots. */
const minecraftScript = (config: GameRuntimeConfig): ScriptedRun =>
	eulaAcceptedInEnv(config, MINECRAFT_EULA)
		? { lines: ["Starting minecraft server", "Done (1.2s)!"] }
		: { exitCode: 1, lines: ["[init] Resolving type", ITZG_REFUSAL] };

describe("EULA exit detection helpers (v5 B7)", () => {
	test("recognises the itzg and vanilla refusal lines only", () => {
		expect(isEulaRefusalLine(ITZG_REFUSAL)).toBe(true);
		expect(isEulaRefusalLine(VANILLA_REFUSAL)).toBe(true);
		expect(
			isEulaRefusalLine("Must accept the Minecraft EULA by setting EULA=TRUE")
		).toBe(true);
		expect(isEulaRefusalLine("[init] Accepting EULA via env")).toBe(false);
		expect(isEulaRefusalLine("Loaded eula.txt")).toBe(false);
		expect(isEulaRefusalLine("Done (3.1s)! For help, type help")).toBe(false);
	});

	test("the env check is case-insensitive like the images", () => {
		expect(
			eulaAcceptedInEnv(runtimeConfig({ env: ACCEPTED_ENV }), MINECRAFT_EULA)
		).toBe(true);
		expect(
			eulaAcceptedInEnv(
				runtimeConfig({ env: { EULA: "true" } }),
				MINECRAFT_EULA
			)
		).toBe(true);
		expect(
			eulaAcceptedInEnv(
				runtimeConfig({ env: { EULA: "FALSE" } }),
				MINECRAFT_EULA
			)
		).toBe(false);
		expect(eulaAcceptedInEnv(runtimeConfig(), MINECRAFT_EULA)).toBe(false);
	});

	test("only games with an EULA and an unaccepted env count as EULA exits", () => {
		const refused = { reachedRunning: false, sawRefusal: true };
		expect(exitedForEula(runtimeConfig(), refused)).toBe(true);
		expect(
			exitedForEula(runtimeConfig({ gameId: "minecraft-bedrock" }), refused)
		).toBe(true);
		// Exit before running without a refusal line: still the EULA.
		expect(
			exitedForEula(runtimeConfig(), {
				reachedRunning: false,
				sawRefusal: false,
			})
		).toBe(true);
		// A crash after running without a refusal line is a real crash.
		expect(
			exitedForEula(runtimeConfig(), {
				reachedRunning: true,
				sawRefusal: false,
			})
		).toBe(false);
		expect(exitedForEula(runtimeConfig({ env: ACCEPTED_ENV }), refused)).toBe(
			false
		);
		expect(exitedForEula(runtimeConfig({ gameId: "cs2" }), refused)).toBe(
			false
		);
		expect(exitedForEula(null, refused)).toBe(false);
	});
});

describe("GameManager: EULA exits and the e2e pid seam", () => {
	let dir = "";
	let cleanup: () => Promise<void> = async () => undefined;

	beforeEach(async () => {
		({ cleanup, dir } = await tempDir());
	});
	afterEach(async () => {
		await cleanup();
	});

	function manager(
		driver: RuntimeDriver,
		options: { pidFile?: string } = {}
	): { events: AgentEvent[]; game: GameManager } {
		const events: AgentEvent[] = [];
		const game = new GameManager({
			dataDir: join(dir, "data"),
			driver,
			emit: (event) => events.push(event),
			pidFile: options.pidFile ?? null,
			stateDir: join(dir, "state"),
			timings: {
				crashRestartDelayMs: 20,
				startedFallbackMs: 60_000,
				stopCommandTimeoutMs: 500,
			},
		});
		return { events, game };
	}

	const states = (events: AgentEvent[]) =>
		events.flatMap((event) => (event.event === "state" ? [event] : []));

	test("an exit for the unset EULA reports a stopped status, not a crash loop", async () => {
		const driver = new FakeDriver({ script: minecraftScript });
		const { events, game } = manager(driver);
		await game.onWelcome(runtimeConfig());
		await waitFor(() => game.state === "stopped" && game.eulaNotAccepted);
		// The exit is classified synchronously: no crash restart was scheduled.
		expect(game.restartPending).toBe(false);
		expect(game.console.history(50).join("\n")).not.toContain("Restarting in");
		expect(driver.launches).toHaveLength(1);
		const seen = states(events);
		expect(seen.some((event) => event.state === "crashed")).toBe(false);
		expect(seen.at(-1)).toEqual({
			event: "state",
			reason: EULA_NOT_ACCEPTED_REASON,
			state: "stopped",
		});
		expect(game.console.history(50).join("\n")).toContain(MINECRAFT_EULA.url);

		// A welcome without the EULA does not retry: an autostart would have
		// launched before onWelcome resolved, and nothing is scheduled.
		await game.onWelcome(runtimeConfig());
		expect(game.restartPending).toBe(false);
		expect(driver.launches).toHaveLength(1);

		// Once the control plane sends the accepted config, autostart resumes.
		await game.onWelcome(runtimeConfig({ env: ACCEPTED_ENV }));
		await waitFor(() => game.state === "running");
		expect(game.eulaNotAccepted).toBe(false);
		expect(driver.launches).toHaveLength(2);
		await game.stop();
	});

	test("an explicit start retries even while blocked on the EULA", async () => {
		const driver = new FakeDriver({ script: minecraftScript });
		const { game } = manager(driver);
		await game.onWelcome(runtimeConfig());
		await waitFor(() => game.eulaNotAccepted);
		await game.start();
		await waitFor(() => driver.launches.length === 2 && game.eulaNotAccepted);
		expect(game.state).toBe("stopped");
	});

	test("a game with the EULA accepted still crash-restarts as before", async () => {
		const driver = new FakeDriver({ script: minecraftScript });
		const { events, game } = manager(driver);
		await game.onWelcome(runtimeConfig({ env: ACCEPTED_ENV }));
		await waitFor(() => game.state === "running");
		driver.crash();
		await waitFor(() => driver.launches.length === 2);
		expect(states(events).some((event) => event.state === "crashed")).toBe(
			true
		);
		expect(game.eulaNotAccepted).toBe(false);
		await waitFor(() => game.state === "running");
		await game.stop();
	});

	test("writes the handle pid to the e2e pid file and removes it on exit", async () => {
		const pidFile = join(dir, "e2e", "game.pid");
		const driver = new FakeDriver({ pid: 4242, script: minecraftScript });
		const { game } = manager(driver, { pidFile });
		await game.onWelcome(runtimeConfig({ env: ACCEPTED_ENV }));
		await waitFor(() => game.state === "running");
		await waitFor(() => Bun.file(pidFile).size > 0);
		expect(await Bun.file(pidFile).text()).toBe("4242");
		await game.stop();
		await waitFor(() => game.state === "stopped");
		await Bun.sleep(20);
		expect(await Bun.file(pidFile).exists()).toBe(false);
	});

	test("falls back to the runtime's host pid (docker) when the handle has none", async () => {
		const pidFile = join(dir, "game.pid");
		const driver = new FakeDriver({ hostPid: 777, script: minecraftScript });
		const { game } = manager(driver, { pidFile });
		await game.onWelcome(runtimeConfig({ env: ACCEPTED_ENV }));
		await waitFor(() => Bun.file(pidFile).size > 0);
		expect(await Bun.file(pidFile).text()).toBe("777");
		await game.stop();
	});

	test("writes no pid file without the seam", async () => {
		const driver = new FakeDriver({ pid: 4242, script: minecraftScript });
		const { game } = manager(driver);
		await game.onWelcome(runtimeConfig({ env: ACCEPTED_ENV }));
		await waitFor(() => game.state === "running");
		expect(await Bun.file(join(dir, "state", "game.pid")).exists()).toBe(false);
		await game.stop();
	});
});

describe("AGENT_E2E_PID_FILE config (v5 e2e seam)", () => {
	const env = {
		AGENT_CONTROL_PLANE_URL: "https://cp.example.com",
		AGENT_SERVER_ID: "srv_1",
		AGENT_TOKEN: "token-123456",
	};

	test("is off by default and resolved to an absolute path when set", () => {
		expect(parseAgentConfig(env).e2ePidFile).toBeNull();
		expect(
			parseAgentConfig({ ...env, AGENT_E2E_PID_FILE: "/tmp/e2e/game.pid" })
				.e2ePidFile
		).toBe("/tmp/e2e/game.pid");
		expect(
			parseAgentConfig({
				...env,
				AGENT_E2E_PID_FILE: "/tmp/e2e/game.pid",
				NODE_ENV: "test",
			}).e2ePidFile
		).toBe("/tmp/e2e/game.pid");
	});

	test("is refused when NODE_ENV=production", () => {
		expect(() =>
			parseAgentConfig({
				...env,
				AGENT_E2E_PID_FILE: "/tmp/game.pid",
				NODE_ENV: "production",
			})
		).toThrow("AGENT_E2E_PID_FILE");
		// Production without the seam is unaffected.
		expect(
			parseAgentConfig({ ...env, NODE_ENV: "production" }).e2ePidFile
		).toBeNull();
	});
});

describe("docker pull rate limits (v5 H2)", () => {
	let dir = "";
	let cleanup: () => Promise<void> = async () => undefined;

	beforeEach(async () => {
		({ cleanup, dir } = await tempDir());
	});
	afterEach(async () => {
		await cleanup();
	});

	const RATE_LIMIT_ERROR =
		"Error response from daemon: toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading: https://www.docker.com/increase-rate-limit";

	/**
	 * A fake `docker` whose first `limited` pulls answer Docker Hub's 429,
	 * and whose `image inspect` fails (no cached copy).
	 */
	async function rateLimitedDocker(limited: number): Promise<string> {
		const path = join(dir, "docker");
		const counter = join(dir, "pulls");
		await writeFile(
			path,
			[
				"#!/bin/sh",
				`echo "$@" >> "${join(dir, "calls")}"`,
				'if [ "$1" = "pull" ]; then',
				`  n=$(cat "${counter}" 2>/dev/null || echo 0)`,
				"  n=$((n + 1))",
				`  echo "$n" > "${counter}"`,
				`  if [ "$n" -le ${limited} ]; then echo "${RATE_LIMIT_ERROR}" >&2; exit 1; fi`,
				'  echo "abcdef123456: Pull complete"',
				"  exit 0",
				"fi",
				'if [ "$1" = "image" ]; then exit 1; fi',
				'if [ "$1" = "inspect" ]; then echo \'{"State":{"Pid":4321,"Running":true}}\'; exit 0; fi',
				"exit 0",
				"",
			].join("\n")
		);
		await chmod(path, 0o755);
		return path;
	}

	const pulls = async () =>
		(await Bun.file(join(dir, "calls")).text())
			.split("\n")
			.filter((line) => line.startsWith("pull ")).length;

	test("recognises Docker Hub's 429 answers", () => {
		expect(isPullRateLimited(RATE_LIMIT_ERROR)).toBe(true);
		expect(
			isPullRateLimited(
				"Error response from daemon: received unexpected HTTP status: 429 Too Many Requests"
			)
		).toBe(true);
		expect(isPullRateLimited("manifest unknown")).toBe(false);
		expect(PULL_RATE_LIMIT_RETRY_DELAYS_MS.length).toBeGreaterThan(0);
	});

	test("retries a rate-limited pull with backoff and then succeeds", async () => {
		const docker = await rateLimitedDocker(2);
		const driver = new DockerDriver({
			dataDir: dir,
			docker,
			pullRetryDelaysMs: [5, 5, 5],
		});
		const messages: string[] = [];
		await driver.install(
			runtimeConfig({ env: ACCEPTED_ENV }),
			(message) => messages.push(message),
			new AbortController().signal
		);
		expect(await pulls()).toBe(3);
		expect(
			messages.filter((m) => m.startsWith("Docker Hub rate limit reached"))
		).toHaveLength(2);
		expect(messages.at(-1)).toBe("Image ready");
	});

	test("gives up after the bounded retries with a clear error", async () => {
		const docker = await rateLimitedDocker(10);
		const driver = new DockerDriver({
			dataDir: dir,
			docker,
			pullRetryDelaysMs: [5, 5],
		});
		const error = await driver
			.install(
				runtimeConfig({ env: ACCEPTED_ENV }),
				() => undefined,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(await pulls()).toBe(3);
		expect((error as { code?: string }).code).toBe("internal");
		expect((error as Error).message).toContain(
			"Docker Hub rate limit reached after 3 attempts"
		);
	});

	test("other pull failures are not retried", async () => {
		const path = join(dir, "docker");
		await writeFile(
			path,
			[
				"#!/bin/sh",
				`echo "$@" >> "${join(dir, "calls")}"`,
				'if [ "$1" = "pull" ]; then echo "manifest unknown" >&2; exit 1; fi',
				"exit 1",
				"",
			].join("\n")
		);
		await chmod(path, 0o755);
		const driver = new DockerDriver({
			dataDir: dir,
			docker: path,
			pullRetryDelaysMs: [5, 5],
		});
		const error = await driver
			.install(
				runtimeConfig({ env: ACCEPTED_ENV }),
				() => undefined,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(await pulls()).toBe(1);
		expect((error as Error).message).toBe(
			"docker pull failed: manifest unknown"
		);
	});

	test("cancelling during the backoff stops the install", async () => {
		const docker = await rateLimitedDocker(10);
		const driver = new DockerDriver({
			dataDir: dir,
			docker,
			pullRetryDelaysMs: [60_000],
		});
		const abort = new AbortController();
		const install = driver
			.install(
				runtimeConfig({ env: ACCEPTED_ENV }),
				(message) => {
					if (message.startsWith("Docker Hub rate limit")) {
						abort.abort();
					}
				},
				abort.signal
			)
			.catch((e: unknown) => e);
		const error = await install;
		expect((error as { code?: string }).code).toBe("busy");
		expect(await pulls()).toBe(1);
	});

	test("hostPid reads the container's init pid", async () => {
		const docker = await rateLimitedDocker(0);
		const driver = new DockerDriver({ dataDir: dir, docker });
		expect(await driver.hostPid()).toBe(4321);
	});
});
