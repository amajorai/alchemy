import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Create an isolated temp directory (realpath'd) and a cleanup function. */
export async function tempDir(prefix = "agent-test-"): Promise<{
	cleanup: () => Promise<void>;
	dir: string;
}> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	return { cleanup: () => rm(dir, { force: true, recursive: true }), dir };
}
