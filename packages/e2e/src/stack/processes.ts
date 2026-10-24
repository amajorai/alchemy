import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const STOP_GRACE_MS = 10_000;

export interface ManagedProcess {
	readonly exited: Promise<number | null>;
	readonly name: string;
	readonly proc: ChildProcess;
	stop: () => Promise<void>;
}

function killGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (proc.pid === undefined) {
		return;
	}
	try {
		// Negative pid: the whole process group (agents and fake games the
		// API spawned, Next.js workers), not just the direct child.
		process.kill(-proc.pid, signal);
	} catch {
		try {
			proc.kill(signal);
		} catch {
			// Already gone.
		}
	}
}

/**
 * Spawn `command` in its own process group with stdout/stderr appended to
 * `logPath`. `stop()` sends SIGTERM to the group, then SIGKILL after a grace.
 */
export function startProcess(options: {
	args: string[];
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	logPath: string;
	name: string;
}): ManagedProcess {
	const log: WriteStream = createWriteStream(options.logPath, { flags: "a" });
	const proc = spawn(options.command, options.args, {
		cwd: options.cwd,
		detached: true,
		env: options.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	proc.stdout?.pipe(log, { end: false });
	proc.stderr?.pipe(log, { end: false });
	const exited = new Promise<number | null>((resolve) => {
		proc.once("exit", (code, signal) => {
			log.write(
				`\n[e2e] ${options.name} exited code=${code} signal=${signal}\n`
			);
			resolve(code);
		});
		proc.once("error", (error) => {
			log.write(`\n[e2e] ${options.name} failed to spawn: ${error.message}\n`);
			resolve(null);
		});
	});
	let stopping: Promise<void> | null = null;
	const stop = (): Promise<void> => {
		stopping ??= (async () => {
			if (proc.exitCode === null && proc.signalCode === null) {
				killGroup(proc, "SIGTERM");
				const done = await Promise.race([
					exited.then(() => true),
					sleep(STOP_GRACE_MS).then(() => false),
				]);
				if (!done) {
					killGroup(proc, "SIGKILL");
					await exited;
				}
			}
			// Children that outlived the leader (e.g. a fake game) go too.
			killGroup(proc, "SIGKILL");
			await new Promise<void>((resolve) => log.end(() => resolve()));
		})();
		return stopping;
	};
	return { exited, name: options.name, proc, stop };
}
