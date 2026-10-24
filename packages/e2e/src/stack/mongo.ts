import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { MongoBinary } from "mongodb-memory-server";

import { freePort, waitForPort } from "./net";

const MONGOD_START_TIMEOUT_MS = 60_000;

export interface RunningMongo {
	stop: () => Promise<void>;
	uri: string;
}

/**
 * Start a throwaway mongod from the mongodb-memory-server binary cache.
 *
 * Fails closed: if the binary cannot be obtained or mongod does not listen,
 * this throws (the e2e run must not continue against no database). The
 * binary is spawned directly because MongoMemoryServer's own port probe
 * fails on hosts without IPv6.
 */
export async function startMongo(
	parentDir: string,
	logFile: NodeJS.WritableStream
): Promise<RunningMongo> {
	const binary = await MongoBinary.getPath();
	const port = await freePort();
	const dbPath = await mkdtemp(join(parentDir, "mongod-"));
	const proc: ChildProcess = spawn(
		binary,
		["--port", String(port), "--bind_ip", "127.0.0.1", "--dbpath", dbPath],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);
	proc.stdout?.pipe(logFile, { end: false });
	proc.stderr?.pipe(logFile, { end: false });
	const exited = new Promise<number | null>((resolve) => {
		proc.once("exit", (code) => resolve(code));
	});
	const ready = await Promise.race([
		waitForPort(port, MONGOD_START_TIMEOUT_MS),
		exited.then(() => false),
	]);
	if (!ready) {
		proc.kill("SIGKILL");
		throw new Error(
			`mongod (${binary}) did not start on port ${port}; see the mongod log`
		);
	}
	return {
		async stop() {
			if (proc.exitCode === null) {
				proc.kill("SIGTERM");
				await exited;
			}
			await rm(dbPath, { force: true, recursive: true });
		},
		uri: `mongodb://127.0.0.1:${port}/alchemy-e2e`,
	};
}
