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

/**
 * Whether the root-only tests should run. Not root means they skip, except
 * with REQUIRE_ROOT_TESTS=1 (the CI agent-root lane), where a non-root run
 * throws so a silently skipped root suite cannot pass.
 */
export function rootTestMode(): boolean {
	return rootTestModeFor(process.getuid?.(), process.env);
}

/** {@link rootTestMode} for an explicit uid and environment. */
export function rootTestModeFor(
	uid: number | undefined,
	env: Record<string, string | undefined>
): boolean {
	if (uid === 0) {
		return true;
	}
	if (env.REQUIRE_ROOT_TESTS === "1") {
		throw new Error(
			`REQUIRE_ROOT_TESTS=1 but the agent tests run as uid ${String(uid)}, not root`
		);
	}
	return false;
}
