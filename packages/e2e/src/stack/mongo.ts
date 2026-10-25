import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { MongoBinary } from "mongodb-memory-server";

import { freePort, waitForPort } from "./net";

const MONGOD_START_TIMEOUT_MS = 60_000;
const DEFAULT_DATABASE = "alchemy-e2e";

export interface RunningMongo {
	stop: () => Promise<void>;
	uri: string;
}

export interface MongoOptions {
	/** Database name in the returned URI (default `alchemy-e2e`). */
	database?: string;
	/**
	 * A persistent data directory (the dev stack's `.dev/mongo`), kept on
	 * stop. Default: a fresh temp directory under `parentDir`, removed on stop.
	 */
	dbPath?: string;
}

/**
 * Start a mongod from the mongodb-memory-server binary cache: throwaway
 * for the e2e stack and the CI gate, persistent for the dev stack.
 *
 * Fails closed: if the binary cannot be obtained or mongod does not listen,
 * this throws (the run must not continue against no database). The binary
 * is spawned directly because MongoMemoryServer's own port probe fails on
 * hosts without IPv6.
 */
export async function startMongo(
	parentDir: string,
	logFile: NodeJS.WritableStream,
	options: MongoOptions = {}
): Promise<RunningMongo> {
	const binary = await MongoBinary.getPath();
	const port = await freePort();
	const persistent = options.dbPath !== undefined;
	const dbPath = options.dbPath ?? (await mkdtemp(join(parentDir, "mongod-")));
	if (persistent) {
		await mkdir(dbPath, { recursive: true });
	}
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
			`mongod (${binary}) did not start on port ${port} with --dbpath ${dbPath}; see the mongod log${persistent ? " (another mongod may hold the lock on this directory)" : ""}`
		);
	}
	return {
		async stop() {
			if (proc.exitCode === null) {
				proc.kill("SIGTERM");
				await exited;
			}
			if (!persistent) {
				await rm(dbPath, { force: true, recursive: true });
			}
		},
		uri: `mongodb://127.0.0.1:${port}/${options.database ?? DEFAULT_DATABASE}`,
	};
}
