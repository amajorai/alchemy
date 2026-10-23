import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";
import { AgentError } from "../errors";
import { createLogger } from "../log";
import { readLines, sleep, withTimeout } from "../util";
import { expandEnv } from "./env";
import { hostMemoryBytes, ProcessSampler } from "./procfs";
import type {
	GameHandle,
	LineSink,
	RuntimeDriver,
	RuntimeExecResult,
	RuntimeUsage,
} from "./types";

const log = createLogger("runtime:process");

const PASSTHROUGH_ENV = [
	"PATH",
	"HOME",
	"USER",
	"LANG",
	"LC_ALL",
	"TZ",
	"TMPDIR",
	"TERM",
	"BUN_INSTALL",
	"JAVA_HOME",
];

function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Already gone.
		}
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export interface ProcessDriverOptions {
	command: string;
	dataDir: string;
	stateDir: string;
}

/** Runs the game as a plain child process (`sh -c <command>`) in the data dir. */
export class ProcessDriver implements RuntimeDriver {
	readonly kind = "process" as const;
	private readonly options: ProcessDriverOptions;
	private readonly sampler = new ProcessSampler();

	constructor(options: ProcessDriverOptions) {
		this.options = options;
	}

	private get pidFile(): string {
		return join(this.options.stateDir, "game.pid");
	}

	async attach(): Promise<GameHandle | null> {
		// A child process cannot be re-attached after an agent restart; kill any
		// orphan so it does not hold the game port.
		try {
			const pid = Number((await readFile(this.pidFile, "utf8")).trim());
			if (pid > 1 && isAlive(pid)) {
				log.warn("killing orphaned game process", { pid });
				signalGroup(pid, "SIGKILL");
				for (let i = 0; i < 50 && isAlive(pid); i += 1) {
					await sleep(100);
				}
			}
		} catch {
			// No pid file.
		}
		await rm(this.pidFile, { force: true });
		return null;
	}

	exec(): Promise<RuntimeExecResult> {
		return Promise.reject(
			new AgentError(
				"unsupported",
				"The process runtime cannot run commands inside the game"
			)
		);
	}

	async install(): Promise<void> {
		await mkdir(this.options.dataDir, { recursive: true });
	}

	async launch(
		config: GameRuntimeConfig,
		onLine: LineSink
	): Promise<GameHandle> {
		await mkdir(this.options.dataDir, { recursive: true });
		const env: Record<string, string> = {};
		for (const key of PASSTHROUGH_ENV) {
			const value = process.env[key];
			if (value !== undefined) {
				env[key] = value;
			}
		}
		Object.assign(env, expandEnv(config));
		const proc = Bun.spawn(["sh", "-c", this.options.command], {
			cwd: this.options.dataDir,
			detached: true,
			env,
			stderr: "pipe",
			stdin: "pipe",
			stdout: "pipe",
		});
		const { pid } = proc;
		await writeFile(this.pidFile, String(pid)).catch(() => undefined);
		const sink: LineSink = onLine;
		const streams = Promise.all([
			readLines(proc.stdout, sink),
			readLines(proc.stderr, sink),
		]);
		const exited = (async () => {
			const code = await proc.exited;
			// Let the pipes drain so the final lines are not lost.
			await withTimeout(streams, 2000);
			await rm(this.pidFile, { force: true }).catch(() => undefined);
			return code;
		})();
		let done = false;
		exited.then(() => {
			done = true;
		});

		return {
			exited,
			kill: async () => {
				signalGroup(pid, "SIGKILL");
				await withTimeout(exited, 5000);
			},
			pid,
			terminate: async () => {
				signalGroup(pid, "SIGTERM");
				if ((await withTimeout(exited, 10_000)) === undefined) {
					signalGroup(pid, "SIGKILL");
				}
			},
			write: async (line: string) => {
				if (done || proc.exitCode !== null) {
					throw new AgentError("not_running", "Game process is not running");
				}
				try {
					proc.stdin.write(`${line}\n`);
					await proc.stdin.flush();
				} catch (error) {
					throw new AgentError(
						"not_running",
						`Could not write to the game console: ${String(error)}`,
						{ cause: error }
					);
				}
			},
		};
	}

	async remove(): Promise<void> {
		// Nothing cached outside the data dir.
	}

	async usage(handle: GameHandle | null): Promise<RuntimeUsage> {
		const memoryLimitBytes = await hostMemoryBytes();
		if (!handle?.pid) {
			return { cpuPercent: 0, memoryBytes: 0, memoryLimitBytes };
		}
		const sample = await this.sampler.sample(handle.pid);
		return { ...sample, memoryLimitBytes };
	}
}
