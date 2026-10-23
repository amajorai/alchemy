/**
 * Content hashes of the sources a Bun bundle is built from (v3 F4).
 * Side-effect free and Node-safe, so the API server can compute the
 * current agent build id without building anything.
 *
 * Paths are hashed relative to the repo root, so the same commit hashes
 * the same in every checkout (CI, the control plane's release directories,
 * a developer machine).
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The monorepo root (this file is packages/infra/src/bundle-hash.ts). */
export const REPO_ROOT = resolve(
	fileURLToPath(new URL("../../..", import.meta.url))
);

const HASHED_EXTENSIONS = /\.(?:[cm]?[jt]sx?|json)$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(["node_modules", ".turbo", "dist", "test"]);
/** Length of a build id (hex characters of the SHA-256). */
export const BUILD_ID_LENGTH = 16;

const collectFiles = (path: string, out: string[]): void => {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat) {
		throw new Error(`Bundle source ${path} does not exist`);
	}
	if (stat.isFile()) {
		out.push(path);
		return;
	}
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry.name)) {
				collectFiles(child, out);
			}
		} else if (
			entry.isFile() &&
			HASHED_EXTENSIONS.test(entry.name) &&
			!TEST_FILE.test(entry.name)
		) {
			out.push(child);
		}
	}
};

/**
 * SHA-256 (hex) over every source file below `paths` (files or
 * directories, relative to `repoRoot`; tests and node_modules skipped),
 * keyed by repo-relative path, plus `extra` strings (toolchain version,
 * build options).
 */
export function sourceTreeHash(
	paths: readonly string[],
	options: { extra?: readonly string[]; repoRoot?: string } = {}
): string {
	const root = resolve(options.repoRoot ?? REPO_ROOT);
	const files: string[] = [];
	for (const path of paths) {
		collectFiles(resolve(root, path), files);
	}
	const entries = [
		...new Set(files.map((file) => relative(root, file).split(sep).join("/"))),
	].sort();
	const hash = createHash("sha256");
	for (const extra of options.extra ?? []) {
		hash.update(`extra\0${extra}\0`);
	}
	for (const entry of entries) {
		const content = createHash("sha256")
			.update(readFileSync(join(root, entry)))
			.digest("hex");
		hash.update(`file\0${entry}\0${content}\0`);
	}
	return hash.digest("hex");
}

/** Everything the agent bundle is built from (repo-relative). */
export const AGENT_BUNDLE_SOURCES = [
	"packages/infra/src/agent-entry.ts",
	"packages/infra/src/bun-bundle.ts",
	"apps/agent/src",
	"apps/agent/package.json",
	"packages/shared/src",
	"packages/shared/package.json",
	"bun.lock",
] as const;

/** Everything the waker bundle is built from (repo-relative). */
export const WAKER_BUNDLE_SOURCES = [
	"packages/infra/src/waker-entry.ts",
	"packages/infra/src/bun-bundle.ts",
	"apps/waker/src",
	"apps/waker/package.json",
	"packages/shared/src",
	"packages/shared/package.json",
	"bun.lock",
] as const;

/** The Bun version that builds (and therefore shapes) the bundle. */
const toolchain = (): string => `bun ${process.versions.bun ?? "unknown"}`;

/**
 * Build id of the agent bundle these sources produce: the first
 * {@link BUILD_ID_LENGTH} hex characters of their content hash. Baked into
 * the bundle as `process.env.AGENT_BUILD_ID`. It changes only when the
 * agent's code, the shared contract, the lockfile or the Bun version
 * changes, so an unrelated commit neither restarts agents nor marks them
 * outdated.
 */
export function agentBuildId(repoRoot: string = REPO_ROOT): string {
	return sourceTreeHash(AGENT_BUNDLE_SOURCES, {
		extra: [toolchain(), "agent"],
		repoRoot,
	}).slice(0, BUILD_ID_LENGTH);
}

/** Content hash of the waker bundle's sources (cache key, like {@link agentBuildId}). */
export function wakerBuildId(repoRoot: string = REPO_ROOT): string {
	return sourceTreeHash(WAKER_BUNDLE_SOURCES, {
		extra: [toolchain(), "waker"],
		repoRoot,
	}).slice(0, BUILD_ID_LENGTH);
}
