import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MongoBinary, MongoMemoryServer } from "mongodb-memory-server";

export interface TestMongo {
	stop: () => Promise<void>;
	uri: string;
}

function freePort(): number {
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: { data: () => undefined },
	});
	const { port } = server;
	server.stop(true);
	return port;
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const socket = await Bun.connect({
				hostname: "127.0.0.1",
				port,
				socket: { data: () => undefined },
			});
			socket.end();
			return true;
		} catch {
			await Bun.sleep(100);
		}
	}
	return false;
}

/** Spawn the downloaded mongod directly (MongoMemoryServer's port probe fails without IPv6). */
async function spawnMongod(): Promise<TestMongo> {
	const binary = await MongoBinary.getPath();
	const port = freePort();
	const dbPath = mkdtempSync(join(tmpdir(), "alchemy-mongod-"));
	const proc = Bun.spawn(
		[
			binary,
			"--port",
			String(port),
			"--bind_ip",
			"127.0.0.1",
			"--dbpath",
			dbPath,
			"--quiet",
		],
		{
			stderr: "ignore",
			stdout: "ignore",
		}
	);
	if (!(await waitForPort(port, 30_000))) {
		proc.kill("SIGKILL");
		throw new Error("mongod did not start");
	}
	return {
		async stop() {
			proc.kill("SIGTERM");
			await proc.exited;
			rmSync(dbPath, { force: true, recursive: true });
		},
		uri: `mongodb://127.0.0.1:${port}/alchemy-test`,
	};
}

/**
 * Start a throwaway MongoDB (the mongodb-memory-server binary spawned directly,
 * falling back to MongoMemoryServer). Returns null when no mongod can be obtained (e.g.
 * offline) so integration tests can skip.
 */
export async function startTestMongo(): Promise<TestMongo | null> {
	if (process.env.TEST_MONGO_URL) {
		return { stop: () => Promise.resolve(), uri: process.env.TEST_MONGO_URL };
	}
	try {
		return await spawnMongod();
	} catch {
		// Fall back to the managed server below.
	}
	try {
		const server = await MongoMemoryServer.create({
			instance: { ip: "127.0.0.1" },
		});
		return {
			stop: () => server.stop().then(() => undefined),
			uri: server.getUri("alchemy-test"),
		};
	} catch (error) {
		process.stderr.write(
			`[test] MongoDB unavailable, skipping integration tests: ${String(error)}\n`
		);
		return null;
	}
}
