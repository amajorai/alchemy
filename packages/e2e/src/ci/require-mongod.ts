/**
 * CI fail-closed gate (v5 B9): download (or reuse the cached) mongod binary
 * of mongodb-memory-server, start it and stop it again. Exits non-zero when
 * mongod cannot run, so Mongo-backed unit suites can never pass by
 * silently skipping their integration tests.
 *
 *   bun packages/e2e/src/ci/require-mongod.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { startMongo } from "../stack/mongo";

const parent = await mkdtemp(join(tmpdir(), "alchemy-require-mongod-"));
const log = new PassThrough();
const output: string[] = [];
log.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
try {
	const mongo = await startMongo(parent, log);
	process.stdout.write(`mongod is available (${mongo.uri})\n`);
	await mongo.stop();
} catch (error) {
	process.stderr.write(
		`mongod is REQUIRED but could not start: ${error instanceof Error ? error.message : String(error)}\n${output.join("").slice(-4000)}\n`
	);
	process.exitCode = 1;
} finally {
	await rm(parent, { force: true, recursive: true });
}
