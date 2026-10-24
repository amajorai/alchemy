import type { GameRuntimeConfig } from "@alchemy/shared/protocol";

export type LineSink = (line: string) => void;
export type ProgressSink = (message: string, progress: number) => void;

/** A running game instance (container or process). */
export interface GameHandle {
	/** Resolves with the exit code (null if unknown) once the game has exited. */
	readonly exited: Promise<number | null>;
	/** Forcefully kill the game. */
	kill: () => Promise<void>;
	/** Host pid of the game (process runtime only). */
	readonly pid: number | null;
	/** Polite OS-level stop: SIGTERM (process) / `docker stop -t 10` (docker). */
	terminate: () => Promise<void>;
	/** Write one line to the game's stdin. */
	write: (line: string) => Promise<void>;
}

export interface RuntimeUsage {
	cpuPercent: number;
	memoryBytes: number;
	memoryLimitBytes: number;
}

export interface RuntimeExecResult {
	code: number;
	stderr: string;
	stdout: string;
}

export interface RuntimeExecOptions {
	/** Kill the command after this many ms (default 10 s). */
	timeoutMs?: number;
}

export interface RuntimeDriver {
	/** Re-attach to a game that survived an agent restart, or clean up orphans. */
	attach: (
		config: GameRuntimeConfig,
		onLine: LineSink
	) => Promise<GameHandle | null>;
	/**
	 * Run a command inside the running game environment (docker: `docker exec`
	 * in the game container). Throws `unsupported` for runtimes without one
	 * and `not_running` when the game is not running.
	 */
	exec: (
		args: string[],
		options?: RuntimeExecOptions
	) => Promise<RuntimeExecResult>;
	/**
	 * Host pid of the running game when the handle does not carry one
	 * (docker: the container's init process). Used by the v5 e2e pid seam.
	 */
	hostPid?: () => Promise<number | null>;
	/** Download/prepare everything needed to launch (e.g. docker pull). */
	install: (
		config: GameRuntimeConfig,
		onProgress: ProgressSink,
		signal: AbortSignal
	) => Promise<void>;
	readonly kind: "docker" | "process";
	/** Launch the game (recreating the container when the config changed). */
	launch: (config: GameRuntimeConfig, onLine: LineSink) => Promise<GameHandle>;
	/** Remove the container / cached install so the next launch starts fresh. */
	remove: () => Promise<void>;
	usage: (handle: GameHandle | null) => Promise<RuntimeUsage>;
}

export const ZERO_USAGE: RuntimeUsage = {
	cpuPercent: 0,
	memoryBytes: 0,
	memoryLimitBytes: 0,
};
