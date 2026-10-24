import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { type BunPlugin, build } from "bun";

/** Cached bundles of one label kept regardless of age. */
const CACHE_KEEP_NEWEST = 10;
/** Older cached bundles beyond {@link CACHE_KEEP_NEWEST} are removed after this. */
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CACHE_KEY_LENGTH = 24;

export interface BunBundleOptions {
	/**
	 * Bundle cache directory (default `$ALCHEMY_BUNDLE_CACHE`). Used only
	 * together with {@link inputHash}; without either the bundle is built
	 * into a per-process temp directory.
	 */
	cacheDir?: string;
	/**
	 * Compile-time constants (`Bun.build` `define`): expression -> JSON
	 * value, e.g. `{ "process.env.AGENT_BUILD_ID": '"ab12…"' }`.
	 */
	define?: Record<string, string>;
	/** Absolute path of the entrypoint. */
	entry: string;
	/** Output file name inside the bundle directory (e.g. `agent.js`). */
	fileName: string;
	/** Content hash of every input (see `./bundle-hash.ts`); the cache key. */
	inputHash?: string;
	/** Human-readable name for errors (also the cache entry prefix). */
	label: string;
	/** Temp directory prefix (e.g. `alchemy-agent-`). */
	tempPrefix: string;
}

const NATIVE_ADDON = /\.node$/;
const ANY_PATH = /.*/;
const NATIVE_STUB_NAMESPACE = "alchemy-native-addon-stub";

/**
 * Message of the error a stubbed native addon throws when it is required.
 * Exported for tests.
 */
export const NATIVE_ADDON_STUB_MESSAGE =
	"native addons are not shipped in Alchemy bundles";

/**
 * Bun.build plugin: every `*.node` import resolves to a module that throws
 * when it is evaluated, instead of being emitted as a hashed asset next to
 * the bundle. Native addons are never loadable on the target anyway (Bun
 * cannot load ssh2's `sshcrypto.node`/`cpu-features`; v4 F9), and the
 * packages that use them require them inside `try`/`catch` and fall back
 * to pure JS. The bundle stays one deterministic file (only the addon's
 * base name is embedded, never a checkout path).
 */
export const nativeAddonStubPlugin: BunPlugin = {
	name: "alchemy-native-addon-stub",
	setup(builder) {
		builder.onResolve({ filter: NATIVE_ADDON }, (args) => ({
			namespace: NATIVE_STUB_NAMESPACE,
			path: args.path,
		}));
		builder.onLoad(
			{ filter: ANY_PATH, namespace: NATIVE_STUB_NAMESPACE },
			(args) => ({
				contents: `throw new Error(${JSON.stringify(`${NATIVE_ADDON_STUB_MESSAGE}: ${basename(args.path)}`)});\n`,
				loader: "js",
			})
		);
	},
};

const runBuild = async (
	options: BunBundleOptions,
	outdir: string
): Promise<void> => {
	const result = await build({
		define: options.define,
		entrypoints: [options.entry],
		format: "esm",
		minify: false,
		naming: options.fileName,
		outdir,
		plugins: [nativeAddonStubPlugin],
		sourcemap: "none",
		target: "bun",
	});
	if (!result.success) {
		const logs = result.logs.map((entry) => String(entry)).join("\n");
		throw new Error(`Failed to bundle the ${options.label}:\n${logs}`);
	}
	const extra = result.outputs
		.map((output) => output.path)
		.filter((path) => !path.endsWith(`/${options.fileName}`));
	if (extra.length > 0) {
		throw new Error(
			`The ${options.label} bundle must be a single file, but Bun also emitted: ${extra.join(", ")}`
		);
	}
};

/** Cache entry name of a bundle: `<label>-<hash of inputs, file name, defines>`. */
export const bundleCacheKey = (
	options: Pick<BunBundleOptions, "define" | "fileName" | "label"> & {
		inputHash: string;
	}
): string => {
	const defines = Object.entries(options.define ?? {}).sort(([a], [b]) =>
		a.localeCompare(b)
	);
	const digest = createHash("sha256")
		.update(
			JSON.stringify([options.inputHash, options.fileName, defines]),
			"utf8"
		)
		.digest("hex")
		.slice(0, CACHE_KEY_LENGTH);
	return `${options.label}-${digest}`;
};

/**
 * Remove old cache entries of `label`: the newest {@link CACHE_KEEP_NEWEST}
 * always stay, and so does anything used within {@link CACHE_MAX_AGE_MS}
 * (a hit refreshes the entry's mtime), so a deploy never loses the bundle
 * it is about to upload.
 */
export const pruneBundleCache = (
	cacheDir: string,
	label: string,
	now: number = Date.now()
): string[] => {
	const prefix = `${label}-`;
	const entries = readdirSync(cacheDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
		.map((entry) => {
			const path = join(cacheDir, entry.name);
			return { mtimeMs: statSync(path).mtimeMs, path };
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const removed: string[] = [];
	for (const entry of entries.slice(CACHE_KEEP_NEWEST)) {
		if (now - entry.mtimeMs > CACHE_MAX_AGE_MS) {
			rmSync(entry.path, { force: true, recursive: true });
			removed.push(entry.path);
		}
	}
	return removed;
};

const isRenameConflict = (error: unknown): boolean => {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "EEXIST" || code === "ENOTEMPTY";
};

/**
 * Build into the cache: a hit returns the cached directory; a miss builds
 * into a temp directory next to it and renames it into place atomically,
 * so concurrent provisioner jobs never see a half-written bundle (the
 * loser of a race discards its copy and uses the winner's).
 */
const buildCached = async (
	options: BunBundleOptions,
	cacheDir: string,
	inputHash: string
): Promise<string> => {
	const finalDir = join(cacheDir, bundleCacheKey({ ...options, inputHash }));
	const cachedFile = join(finalDir, options.fileName);
	if (existsSync(cachedFile)) {
		const now = new Date();
		utimesSync(finalDir, now, now);
		return finalDir;
	}
	await mkdir(cacheDir, { recursive: true });
	const staging = await mkdtemp(join(cacheDir, `.${options.label}-`));
	try {
		await runBuild(options, staging);
		await rename(staging, finalDir);
	} catch (error) {
		await rm(staging, { force: true, recursive: true });
		if (!(isRenameConflict(error) && existsSync(cachedFile))) {
			throw error;
		}
	}
	try {
		pruneBundleCache(cacheDir, options.label);
	} catch {
		// Pruning is housekeeping; a failure must not fail the deploy.
	}
	return finalDir;
};

/**
 * Build `entry` into a single Bun-target ESM file at plan time and return
 * the directory holding it. Runs under Bun (the alchemy CLI is launched with
 * `bun`). The output is deterministic for identical sources, so an
 * unchanged program hashes the same and its unit is not restarted.
 *
 * With an {@link BunBundleOptions.inputHash} and a cache directory
 * (`ALCHEMY_BUNDLE_CACHE`), identical inputs are built once and shared by
 * every provisioner job (v3 F4). Otherwise each process gets its own temp
 * directory, removed when the process exits.
 */
export async function buildBunBundle(
	options: BunBundleOptions
): Promise<string> {
	const cacheDir =
		options.cacheDir ?? (process.env.ALCHEMY_BUNDLE_CACHE?.trim() || undefined);
	if (cacheDir && options.inputHash) {
		return await buildCached(options, cacheDir, options.inputHash);
	}
	const outdir = await mkdtemp(join(tmpdir(), options.tempPrefix));
	process.once("exit", () => {
		rmSync(outdir, { force: true, recursive: true });
	});
	await runBuild(options, outdir);
	return outdir;
}
