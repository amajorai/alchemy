import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isDigestPinnedImage } from "@alchemy/shared/games";
import type {
	ContainerSettings,
	GameRuntimeConfig,
	RuntimePort,
} from "@alchemy/shared/protocol";
import {
	GAME_NETWORK_BRIDGE_INTERFACE,
	GAME_NETWORK_NAME,
	GAME_NETWORK_SUBNET,
} from "@alchemy/shared/protocol";
import { AgentError } from "../errors";
import { createLogger } from "../log";
import { exec, lastLine, readLines, withTimeout } from "../util";
import { expandEnv } from "./env";
import type {
	GameHandle,
	LineSink,
	ProgressSink,
	RuntimeDriver,
	RuntimeExecOptions,
	RuntimeExecResult,
	RuntimeUsage,
} from "./types";
import { ZERO_USAGE } from "./types";

const log = createLogger("runtime:docker");

export const CONTAINER_NAME = "alchemy-game";
const HASH_LABEL = "alchemy.config-hash";
const DEFAULT_EXEC_TIMEOUT_MS = 10_000;
const LAYER_LINE = /^([a-f0-9]{12,64}): (.+)$/;
const SIZE_PATTERN = /^([\d.]+)\s*([KMGTP]?i?B)$/i;
const SIZE_UNITS: Record<string, number> = {
	b: 1,
	gb: 1e9,
	gib: 1024 ** 3,
	kb: 1e3,
	kib: 1024,
	mb: 1e6,
	mib: 1024 ** 2,
	tb: 1e12,
	tib: 1024 ** 4,
};

/** Parse docker's human sizes ("512MiB", "1.5GB"). */
export function parseDockerSize(text: string): number {
	const match = SIZE_PATTERN.exec(text.trim());
	if (!(match?.[1] && match[2])) {
		return 0;
	}
	return Math.round(
		Number(match[1]) * (SIZE_UNITS[match[2].toLowerCase()] ?? 1)
	);
}

/** Parse one `docker stats --format '{{json .}}'` line. */
export function parseDockerStats(line: string): RuntimeUsage {
	try {
		const data = JSON.parse(line) as { CPUPerc?: string; MemUsage?: string };
		const cpuPercent = Number.parseFloat(
			(data.CPUPerc ?? "0").replace("%", "")
		);
		const [used = "0B", limit = "0B"] = (data.MemUsage ?? "").split("/");
		return {
			cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
			memoryBytes: parseDockerSize(used),
			memoryLimitBytes: parseDockerSize(limit),
		};
	} catch {
		return ZERO_USAGE;
	}
}

/** Tracks layer states in `docker pull` output to compute a 0..1 progress. */
export class PullProgress {
	private readonly layers = new Map<string, number>();

	/** Feed a line; returns the overall progress if the line was a layer update. */
	update(line: string): number | null {
		const match = LAYER_LINE.exec(line.trim());
		if (!(match?.[1] && match[2])) {
			return null;
		}
		const status = match[2].toLowerCase();
		let value = this.layers.get(match[1]) ?? 0;
		if (
			status.startsWith("pull complete") ||
			status.startsWith("already exists")
		) {
			value = 1;
		} else if (status.startsWith("extracting")) {
			value = Math.max(value, 0.75);
		} else if (
			status.startsWith("download complete") ||
			status.startsWith("verifying")
		) {
			value = Math.max(value, 0.6);
		} else if (status.startsWith("downloading")) {
			value = Math.max(value, 0.2);
		}
		this.layers.set(match[1], value);
		let sum = 0;
		for (const v of this.layers.values()) {
			sum += v;
		}
		return this.layers.size === 0 ? 0 : sum / this.layers.size;
	}
}

/** Non-public ports are only reachable from the VM itself (v3 H2). */
const LOOPBACK = "127.0.0.1";
/** Fixed sandbox limits applied to every game container (v3 H2). */
export const CONTAINER_ULIMITS = ["nofile=65536:65536", "nproc=4096"] as const;
export const CONTAINER_TMPFS = "/tmp:rw,nosuid,nodev,size=512m";

/** `--publish` value of a port: public ports on every address, others on loopback. */
export function publishArg(port: RuntimePort): string {
	const mapping = `${port.port}:${port.port}/${port.protocol}`;
	return port.public ? mapping : `${LOOPBACK}:${mapping}`;
}

/**
 * Sandbox flags of the game container (v3 H2): no capabilities beyond
 * `capAdd`, no privilege gain through setuid binaries, bounded pids and
 * file descriptors, a private `/tmp`, and the isolated game network.
 */
export function hardeningArgs(container: ContainerSettings): string[] {
	const args = ["--cap-drop", "ALL"];
	for (const capability of container.capAdd) {
		args.push("--cap-add", capability);
	}
	args.push(
		"--security-opt",
		"no-new-privileges:true",
		"--pids-limit",
		String(container.pidsLimit)
	);
	for (const ulimit of CONTAINER_ULIMITS) {
		args.push("--ulimit", ulimit);
	}
	args.push("--tmpfs", CONTAINER_TMPFS, "--network", GAME_NETWORK_NAME);
	return args;
}

/** Hash of everything that requires recreating the container. */
export function configHash(config: GameRuntimeConfig, dataDir: string): string {
	const env = Object.entries(expandEnv(config)).sort(([a], [b]) =>
		a.localeCompare(b)
	);
	return createHash("sha256")
		.update(
			JSON.stringify({
				cpu: config.cpuLimit,
				dataDir,
				env,
				// Every sandbox flag, so containers created before (or with
				// other) hardening settings are recreated on their next start.
				hardening: hardeningArgs(config.container),
				image: config.image,
				memory: config.memoryLimitMb,
				mount: config.dataMountPath,
				publish: config.ports.map(publishArg),
			})
		)
		.digest("hex")
		.slice(0, 32);
}

/** The full `docker run` argument list for the game container. */
export function buildRunArgs(
	config: GameRuntimeConfig,
	options: { dataDir: string; hash: string }
): string[] {
	const args = [
		"run",
		"--detach",
		"--name",
		CONTAINER_NAME,
		"--label",
		`${HASH_LABEL}=${options.hash}`,
		"--label",
		"alchemy.managed=true",
		"--interactive",
		"--restart",
		"no",
		"--stop-timeout",
		"10",
		"--log-driver",
		"json-file",
		"--log-opt",
		"max-size=20m",
		"--log-opt",
		"max-file=3",
		...hardeningArgs(config.container),
		"--volume",
		`${options.dataDir}:${config.dataMountPath}`,
	];
	// Publish ports instead of host networking: replies to a Floating IP
	// must come from the address players dialed, which docker-proxy/NAT
	// guarantees but host-networked UDP servers do not.
	for (const port of config.ports) {
		args.push("--publish", publishArg(port));
	}
	if (config.memoryLimitMb > 0) {
		args.push(
			"--memory",
			`${config.memoryLimitMb}m`,
			"--memory-swap",
			`${config.memoryLimitMb}m`
		);
	}
	if (config.cpuLimit > 0) {
		args.push("--cpus", String(config.cpuLimit));
	}
	for (const [key, value] of Object.entries(expandEnv(config))) {
		args.push("--env", `${key}=${value}`);
	}
	args.push(config.image);
	return args;
}

/**
 * `docker network create` arguments of the game network (ICC disabled).
 * Identical to what the VM's `alchemy-egress` service creates, so the
 * network is the same whichever of the two creates it first.
 */
export const NETWORK_CREATE_ARGS = [
	"network",
	"create",
	"--driver",
	"bridge",
	"--subnet",
	GAME_NETWORK_SUBNET,
	"--opt",
	"com.docker.network.bridge.enable_icc=false",
	"--opt",
	`com.docker.network.bridge.name=${GAME_NETWORK_BRIDGE_INTERFACE}`,
	"--label",
	"alchemy.managed=true",
	GAME_NETWORK_NAME,
] as const;

/**
 * Backoff of `docker pull` retries after a Docker Hub 429 (v5 H2): bounded,
 * so an install fails within about three minutes instead of hanging.
 */
export const PULL_RATE_LIMIT_RETRY_DELAYS_MS = [
	15_000, 45_000, 120_000,
] as const;

/** Docker Hub's pull rate limit answer ("toomanyrequests", HTTP 429). */
const PULL_RATE_LIMIT_PATTERN =
	/toomanyrequests|429 too many requests|pull rate limit/i;

/** Whether `docker pull` stderr is Docker Hub's rate limit (HTTP 429). */
export function isPullRateLimited(stderr: string): boolean {
	return PULL_RATE_LIMIT_PATTERN.test(stderr);
}

interface PullOutcome {
	attempts: number;
	code: number;
	errors: string;
	rateLimited: boolean;
}

/** Sleep `ms`, resolving early when `signal` aborts. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

interface ContainerInfo {
	Config?: { Labels?: Record<string, string> | null; StdinOnce?: boolean };
	State?: { Pid?: number; Running?: boolean; StartedAt?: string };
}

export interface DockerDriverOptions {
	dataDir: string;
	docker?: string;
	/**
	 * Backoff between `docker pull` attempts rate limited by Docker Hub
	 * (v5 H2); one retry per entry. Defaults to
	 * {@link PULL_RATE_LIMIT_RETRY_DELAYS_MS}.
	 */
	pullRetryDelaysMs?: readonly number[];
	/**
	 * Production (v3 H5): refuse images that are not pinned by digest
	 * (`repo@sha256:…`), so a moved tag can never change what runs.
	 */
	requireImageDigest?: boolean;
}

/**
 * Docker runtime.
 *
 * Console input: the container is created with `-i` (stdin kept open, no
 * TTY) and the agent writes commands through a long-lived
 * `docker attach --sig-proxy=false` child whose stdin is a pipe. Because the
 * container's stdin is not "once", closing/losing the attach client never
 * closes the game's stdin, so the attach client is simply re-spawned lazily on
 * the next write (and after agent restarts). Its output is discarded; console
 * output is read from `docker logs -f`, which also lets a restarted agent
 * recover recent scrollback.
 */
export class DockerDriver implements RuntimeDriver {
	readonly kind = "docker" as const;
	private readonly dataDir: string;
	private readonly docker: string;
	private readonly requireImageDigest: boolean;
	private readonly pullRetryDelaysMs: readonly number[];

	constructor(options: DockerDriverOptions) {
		this.dataDir = options.dataDir;
		this.docker = options.docker ?? "docker";
		this.pullRetryDelaysMs =
			options.pullRetryDelaysMs ?? PULL_RATE_LIMIT_RETRY_DELAYS_MS;
		this.requireImageDigest = options.requireImageDigest ?? false;
	}

	private run(args: string[], timeoutMs = 120_000, signal?: AbortSignal) {
		return exec([this.docker, ...args], { signal, timeoutMs });
	}

	private async inspect(): Promise<ContainerInfo | null> {
		const result = await this.run([
			"inspect",
			"--type",
			"container",
			"--format",
			"{{json .}}",
			CONTAINER_NAME,
		]);
		if (result.code !== 0) {
			return null;
		}
		try {
			return JSON.parse(result.stdout) as ContainerInfo;
		} catch {
			return null;
		}
	}

	async install(
		config: GameRuntimeConfig,
		onProgress: ProgressSink,
		signal: AbortSignal
	): Promise<void> {
		const pinned = isDigestPinnedImage(config.image);
		if (this.requireImageDigest && !pinned) {
			throw new AgentError(
				"invalid_params",
				`Refusing image "${config.image}": production agents only run images pinned by digest (repo@sha256:...)`
			);
		}
		onProgress(`Pulling ${config.image}`, 0);
		const outcome = await this.pullWithRetry(config.image, onProgress, signal);
		if (outcome.code !== 0) {
			// Registry hiccup: a locally cached copy is only used when it is
			// provably the same content (a digest reference), or outside
			// production. A cached tag may be a different image (v3 H5).
			const cacheUsable = pinned || !this.requireImageDigest;
			const local = cacheUsable
				? await this.run(["image", "inspect", config.image])
				: null;
			if (local?.code !== 0) {
				const detail = lastLine(outcome.errors) || `exit ${outcome.code}`;
				throw new AgentError(
					"internal",
					outcome.rateLimited
						? `docker pull failed: Docker Hub rate limit reached after ${outcome.attempts} attempts (${detail})`
						: `docker pull failed: ${detail}`
				);
			}
			log.warn("pull failed, using cached image", { image: config.image });
		}
		onProgress("Image ready", 1);
	}

	/**
	 * `docker pull`, retried with backoff while Docker Hub answers 429 (v5
	 * H2). Logs the pull duration and every rate-limited attempt.
	 */
	private async pullWithRetry(
		image: string,
		onProgress: ProgressSink,
		signal: AbortSignal
	): Promise<PullOutcome> {
		const startedAt = performance.now();
		let attempts = 0;
		let rateLimitedAttempts = 0;
		for (;;) {
			attempts += 1;
			const result = await this.pullOnce(image, onProgress, signal);
			if (signal.aborted) {
				throw new AgentError("busy", "Install cancelled");
			}
			const rateLimited = result.code !== 0 && isPullRateLimited(result.errors);
			if (rateLimited) {
				rateLimitedAttempts += 1;
				log.warn("docker pull rate limited (429)", {
					attempt: attempts,
					image,
				});
			}
			const delayMs = rateLimited
				? this.pullRetryDelaysMs[attempts - 1]
				: undefined;
			if (delayMs === undefined) {
				const durationMs = Math.round(performance.now() - startedAt);
				const fields = {
					attempts,
					code: result.code,
					durationMs,
					image,
					rateLimitedAttempts,
				};
				if (result.code === 0) {
					log.info("image pulled", fields);
				} else {
					log.warn("image pull failed", fields);
				}
				return {
					attempts,
					code: result.code,
					errors: result.errors,
					rateLimited,
				};
			}
			onProgress(
				`Docker Hub rate limit reached; retrying in ${Math.ceil(delayMs / 1000)}s (attempt ${attempts + 1}/${this.pullRetryDelaysMs.length + 1})`,
				0
			);
			await abortableSleep(delayMs, signal);
			if (signal.aborted) {
				throw new AgentError("busy", "Install cancelled");
			}
		}
	}

	/** One `docker pull` with progress; returns its exit code and stderr. */
	private async pullOnce(
		image: string,
		onProgress: ProgressSink,
		signal: AbortSignal
	): Promise<{ code: number; errors: string }> {
		const proc = Bun.spawn([this.docker, "pull", image], {
			stderr: "pipe",
			stdin: "ignore",
			stdout: "pipe",
		});
		const onAbort = () => proc.kill("SIGKILL");
		signal.addEventListener("abort", onAbort, { once: true });
		const progress = new PullProgress();
		let lastEmit = 0;
		let lastValue = 0;
		const errors: string[] = [];
		const handle = (line: string) => {
			const value = progress.update(line);
			if (value === null) {
				if (line.trim()) {
					onProgress(line.trim(), lastValue);
				}
				return;
			}
			lastValue = value;
			const now = Date.now();
			if (now - lastEmit > 500 || value === 1) {
				lastEmit = now;
				onProgress(line.trim(), Math.min(0.99, value));
			}
		};
		try {
			await Promise.all([
				readLines(proc.stdout, handle),
				readLines(proc.stderr, (line) => {
					errors.push(line);
					handle(line);
				}),
			]);
			const code = await proc.exited;
			return { code, errors: errors.join("\n") };
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async hostPid(): Promise<number | null> {
		const pid = (await this.inspect())?.State?.Pid;
		return typeof pid === "number" && pid > 0 ? pid : null;
	}

	/**
	 * Create and start the container. `docker run -d -i` (unlike
	 * `docker create -i`) leaves StdinOnce=false, so the game's stdin stays open
	 * across attach clients and container restarts.
	 */
	private async createAndStart(
		config: GameRuntimeConfig,
		hash: string
	): Promise<void> {
		await mkdir(this.dataDir, { recursive: true });
		await this.ensureNetwork();
		const args = buildRunArgs(config, { dataDir: this.dataDir, hash });
		const result = await this.run(args);
		if (result.code !== 0) {
			throw new AgentError(
				"internal",
				`docker run failed: ${lastLine(result.stderr)}`
			);
		}
	}

	/** Create the game network when it is missing (idempotent). */
	private async ensureNetwork(): Promise<void> {
		const existing = await this.run(
			["network", "inspect", "--format", "{{.Name}}", GAME_NETWORK_NAME],
			30_000
		);
		if (existing.code === 0) {
			return;
		}
		const created = await this.run([...NETWORK_CREATE_ARGS], 30_000);
		// Another start may have created it concurrently.
		if (created.code !== 0 && !created.stderr.includes("already exists")) {
			throw new AgentError(
				"internal",
				`docker network create failed: ${lastLine(created.stderr)}`
			);
		}
		log.info("created the game network", { network: GAME_NETWORK_NAME });
	}

	async attach(
		_config: GameRuntimeConfig,
		onLine: LineSink
	): Promise<GameHandle | null> {
		const info = await this.inspect();
		if (!info?.State?.Running) {
			return null;
		}
		log.info("re-attaching to running container");
		return this.handle(onLine, ["--tail", "300"]);
	}

	async launch(
		config: GameRuntimeConfig,
		onLine: LineSink
	): Promise<GameHandle> {
		const hash = configHash(config, this.dataDir);
		const info = await this.inspect();
		const reusable =
			info !== null &&
			info.Config?.Labels?.[HASH_LABEL] === hash &&
			info.Config?.StdinOnce !== true;
		if (reusable) {
			const started = await this.run(["start", CONTAINER_NAME]);
			if (started.code !== 0) {
				throw new AgentError(
					"internal",
					`docker start failed: ${lastLine(started.stderr)}`
				);
			}
		} else {
			if (info) {
				log.info("config changed, recreating container");
				await this.remove();
			}
			await this.createAndStart(config, hash);
		}
		const after = await this.inspect();
		const since = after?.State?.StartedAt;
		return this.handle(
			onLine,
			since
				? ["--since", since]
				: ["--since", String(Math.floor(Date.now() / 1000) - 2)]
		);
	}

	private handle(onLine: LineSink, logArgs: string[]): GameHandle {
		const sink: LineSink = onLine;
		const logs = Bun.spawn(
			[this.docker, "logs", "--follow", ...logArgs, CONTAINER_NAME],
			{ stderr: "pipe", stdin: "ignore", stdout: "pipe" }
		);
		const streams = Promise.all([
			readLines(logs.stdout, sink),
			readLines(logs.stderr, sink),
		]);
		const waiter = Bun.spawn([this.docker, "wait", CONTAINER_NAME], {
			stderr: "ignore",
			stdin: "ignore",
			stdout: "pipe",
		});
		let stdinProc: Bun.Subprocess<"pipe", "ignore", "ignore"> | null = null;
		let done = false;
		const exited = (async () => {
			const out = await new Response(waiter.stdout).text();
			const waitCode = await waiter.exited;
			const parsed = Number.parseInt(out.trim(), 10);
			await withTimeout(streams, 2000);
			logs.kill("SIGKILL");
			// docker attach ignores SIGTERM while the stream is open.
			(stdinProc as Bun.Subprocess | null)?.kill("SIGKILL");
			done = true;
			if (waitCode !== 0 || Number.isNaN(parsed)) {
				return null;
			}
			return parsed;
		})();

		const ensureStdin = () => {
			if (stdinProc && stdinProc.exitCode === null && !stdinProc.killed) {
				return stdinProc;
			}
			stdinProc = Bun.spawn(
				[this.docker, "attach", "--sig-proxy=false", CONTAINER_NAME],
				{ stderr: "ignore", stdin: "pipe", stdout: "ignore" }
			);
			return stdinProc;
		};

		return {
			exited,
			kill: async () => {
				await this.run(["kill", CONTAINER_NAME], 30_000);
				await withTimeout(exited, 10_000);
			},
			pid: null,
			terminate: async () => {
				await this.run(["stop", "-t", "10", CONTAINER_NAME], 60_000);
				await withTimeout(exited, 10_000);
			},
			write: async (line: string) => {
				if (done) {
					throw new AgentError("not_running", "Container is not running");
				}
				const proc = ensureStdin();
				try {
					proc.stdin.write(`${line}\n`);
					await proc.stdin.flush();
				} catch (error) {
					stdinProc = null;
					throw new AgentError(
						"internal",
						`Could not write to the container: ${String(error)}`,
						{ cause: error }
					);
				}
			},
		};
	}

	async exec(
		args: string[],
		options: RuntimeExecOptions = {}
	): Promise<RuntimeExecResult> {
		if (args.length === 0) {
			throw new AgentError("invalid_params", "Nothing to execute");
		}
		const info = await this.inspect();
		if (!info?.State?.Running) {
			throw new AgentError("not_running", "The game container is not running");
		}
		const result = await this.run(
			["exec", CONTAINER_NAME, ...args],
			options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
		);
		if (result.timedOut) {
			throw new AgentError("timeout", `${args[0]} timed out in the container`);
		}
		return { code: result.code, stderr: result.stderr, stdout: result.stdout };
	}

	async remove(): Promise<void> {
		const result = await this.run(["rm", "--force", CONTAINER_NAME], 60_000);
		if (result.code !== 0 && !result.stderr.includes("No such container")) {
			log.warn("docker rm failed", { stderr: lastLine(result.stderr) });
		}
	}

	async usage(handle: GameHandle | null): Promise<RuntimeUsage> {
		if (!handle) {
			return ZERO_USAGE;
		}
		const result = await this.run(
			["stats", "--no-stream", "--format", "{{json .}}", CONTAINER_NAME],
			15_000
		);
		if (result.code !== 0) {
			return ZERO_USAGE;
		}
		return parseDockerStats(result.stdout.trim().split("\n")[0] ?? "");
	}
}
