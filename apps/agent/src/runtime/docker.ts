import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";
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
				image: config.image,
				memory: config.memoryLimitMb,
				mount: config.dataMountPath,
			})
		)
		.digest("hex")
		.slice(0, 32);
}

interface ContainerInfo {
	Config?: { Labels?: Record<string, string> | null; StdinOnce?: boolean };
	State?: { Running?: boolean; StartedAt?: string };
}

export interface DockerDriverOptions {
	dataDir: string;
	docker?: string;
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

	constructor(options: DockerDriverOptions) {
		this.dataDir = options.dataDir;
		this.docker = options.docker ?? "docker";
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
		onProgress(`Pulling ${config.image}`, 0);
		const proc = Bun.spawn([this.docker, "pull", config.image], {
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
		await Promise.all([
			readLines(proc.stdout, handle),
			readLines(proc.stderr, (line) => {
				errors.push(line);
				handle(line);
			}),
		]);
		const code = await proc.exited;
		signal.removeEventListener("abort", onAbort);
		if (signal.aborted) {
			throw new AgentError("busy", "Install cancelled");
		}
		if (code !== 0) {
			// Offline or registry hiccup: fall back to a locally cached image.
			const local = await this.run(["image", "inspect", config.image]);
			if (local.code !== 0) {
				throw new AgentError(
					"internal",
					`docker pull failed: ${lastLine(errors.join("\n")) || `exit ${code}`}`
				);
			}
			log.warn("pull failed, using cached image", { image: config.image });
		}
		onProgress("Image ready", 1);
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
		const args = [
			"run",
			"--detach",
			"--name",
			CONTAINER_NAME,
			"--label",
			`${HASH_LABEL}=${hash}`,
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
			"--volume",
			`${this.dataDir}:${config.dataMountPath}`,
		];
		// Publish ports instead of host networking: replies to a Floating IP
		// must come from the address players dialed, which docker-proxy/NAT
		// guarantees but host-networked UDP servers do not.
		for (const port of config.ports) {
			args.push("--publish", `${port.port}:${port.port}/${port.protocol}`);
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
		const result = await this.run(args);
		if (result.code !== 0) {
			throw new AgentError(
				"internal",
				`docker run failed: ${lastLine(result.stderr)}`
			);
		}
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
