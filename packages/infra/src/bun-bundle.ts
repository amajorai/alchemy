import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { build } from "bun";

export interface BunBundleOptions {
	/** Absolute path of the entrypoint. */
	entry: string;
	/** Output file name inside the temp directory (e.g. `agent.js`). */
	fileName: string;
	/** Human-readable name for errors. */
	label: string;
	/** Temp directory prefix (e.g. `alchemy-agent-`). */
	tempPrefix: string;
}

/**
 * Build `entry` into a single Bun-target ESM file at plan time and return
 * the directory holding it. Runs under Bun (the alchemy CLI is launched with
 * `bun`). Each process gets its own temp directory, so concurrent
 * provisioner jobs never share output; the directory is removed when the
 * process exits. The output is deterministic for identical sources, so an
 * unchanged program hashes the same and its unit is not restarted.
 */
export async function buildBunBundle(
	options: BunBundleOptions
): Promise<string> {
	const outdir = await mkdtemp(join(tmpdir(), options.tempPrefix));
	process.once("exit", () => {
		rmSync(outdir, { force: true, recursive: true });
	});
	const result = await build({
		entrypoints: [options.entry],
		format: "esm",
		minify: false,
		naming: options.fileName,
		outdir,
		sourcemap: "none",
		target: "bun",
	});
	if (!result.success) {
		const logs = result.logs.map((entry) => String(entry)).join("\n");
		throw new Error(`Failed to bundle the ${options.label}:\n${logs}`);
	}
	return outdir;
}
