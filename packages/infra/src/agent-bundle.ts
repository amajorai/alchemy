import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AGENT_BUNDLE_FILE } from "@alchemy/agent/service";
import { build } from "bun";
import { Effect } from "effect";

const ENTRY = fileURLToPath(new URL("./agent-entry.ts", import.meta.url));

/**
 * Build the agent into a single Bun-target ESM file (`<dir>/agent.js`) at
 * plan time. Runs under Bun (the alchemy CLI is launched with `bun`). Each
 * process gets its own temp directory, so concurrent provisioner jobs never
 * share output; the directory is removed when the process exits. The
 * output is deterministic for identical sources, so an unchanged agent
 * hashes the same and the unit is not restarted.
 */
export const buildAgentBundle: Effect.Effect<string> = Effect.promise(
	async () => {
		const outdir = await mkdtemp(join(tmpdir(), "alchemy-agent-"));
		process.once("exit", () => {
			rmSync(outdir, { force: true, recursive: true });
		});
		const result = await build({
			entrypoints: [ENTRY],
			format: "esm",
			minify: false,
			naming: AGENT_BUNDLE_FILE,
			outdir,
			sourcemap: "none",
			target: "bun",
		});
		if (!result.success) {
			const logs = result.logs.map((entry) => String(entry)).join("\n");
			throw new Error(`Failed to bundle the agent:\n${logs}`);
		}
		return outdir;
	}
);
