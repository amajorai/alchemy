import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	realpath,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	CRASH_REPORT_MAX_AGE_MS,
	CRASH_REPORT_MAX_BYTES,
} from "@alchemy/shared/crashes";
import {
	FILE_SEARCH_MAX_MATCHES_PER_FILE,
	FsSearchParamsSchema,
} from "@alchemy/shared/file-search";
import type { AgentEvent, GameRuntimeConfig } from "@alchemy/shared/protocol";
import { RpcMethods } from "@alchemy/shared/protocol";
import { AGENT_ENV_KEYS } from "../src/config";
import { findCrashReport } from "../src/crash-report";
import { GameManager } from "../src/game";
import { runFsRead, type SearchGrep, type SearchWalk } from "../src/owned";
import { PlayerTracker } from "../src/players";
import type { ParsedParams } from "../src/rpc";
import type {
	GameHandle,
	RuntimeDriver,
	RuntimeUsage,
} from "../src/runtime/types";
import { searchFiles } from "../src/search";
import { SHUTDOWN_ALLOWED_METHODS } from "../src/shutdown";
import { rootTestMode, tempDir, waitFor } from "./helpers";

let dir = "";
let cleanup: () => Promise<void> = async () => undefined;

beforeEach(async () => {
	({ cleanup, dir } = await tempDir());
});
afterEach(async () => {
	await cleanup();
});

const OWNER = { gid: 1000, uid: 1000 };

async function crashFile(
	rel: string,
	content: string,
	ageMs = 0
): Promise<string> {
	const file = join(dir, rel);
	await mkdir(join(file, ".."), { recursive: true });
	await writeFile(file, content);
	const at = new Date(Date.now() - ageMs);
	await utimes(file, at, at);
	return file;
}

describe("crash report (v7 P1)", () => {
	test("the newest fresh file wins, across both dirs", async () => {
		await crashFile("crash-reports/crash-old.txt", "older", 60_000);
		await crashFile("hs_err_pid42.log", "jvm crash", 1000);
		await crashFile("crash-reports/crash-new-server.txt", "newest");
		await crashFile("crash-reports/notes.txt", "not a crash report");
		expect(await findCrashReport({ dataDir: dir, owner: null })).toEqual({
			excerpt: "newest",
			path: "crash-reports/crash-new-server.txt",
			truncated: false,
		});
	});

	test("a file older than the window is ignored; no file gives null", async () => {
		expect(await findCrashReport({ dataDir: dir, owner: null })).toBeNull();
		await crashFile(
			"crash-reports/crash-stale.txt",
			"old crash",
			CRASH_REPORT_MAX_AGE_MS + 60_000
		);
		expect(await findCrashReport({ dataDir: dir, owner: null })).toBeNull();
	});

	test("reads at most 64 KiB from the head and flags truncation", async () => {
		const head = "a".repeat(CRASH_REPORT_MAX_BYTES - 1);
		// A two-byte character cut at the cap is dropped, never mangled.
		await crashFile(
			"crash-reports/crash-big.txt",
			`${head}é${"b".repeat(100)}`
		);
		const report = await findCrashReport({ dataDir: dir, owner: null });
		expect(report?.truncated).toBe(true);
		expect(report?.excerpt).toBe(head);
	});

	test("symlinks out of the data dir are never followed", async () => {
		const outside = await tempDir("agent-outside-");
		try {
			await writeFile(join(outside.dir, "crash-secret.txt"), "secret");
			await writeFile(join(outside.dir, "hs_err_pid1.log"), "secret");
			// The crash-reports dir itself is a symlink out of the data dir.
			await symlink(outside.dir, join(dir, "crash-reports"));
			// A crash-named symlink in the data root.
			await symlink(
				join(outside.dir, "hs_err_pid1.log"),
				join(dir, "hs_err_pid7.log")
			);
			expect(await findCrashReport({ dataDir: dir, owner: null })).toBeNull();
		} finally {
			await outside.cleanup();
		}
	});

	test("never waits past the timeout", async () => {
		await crashFile("crash-reports/crash-x.txt", "x");
		const started = Date.now();
		expect(
			await findCrashReport({ dataDir: dir, owner: null, timeoutMs: 0 })
		).toBeNull();
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test.if(rootTestMode())(
		"reads as the game's file owner (root only)",
		async () => {
			await chmod(dir, 0o755);
			const file = await crashFile("crash-reports/crash-owned.txt", "owned");
			await chmod(join(dir, "crash-reports"), 0o755);
			expect(
				(await findCrashReport({ dataDir: dir, owner: OWNER }))?.excerpt
			).toBe("owned");
			// Unreadable for uid 1000: no report (and no error).
			await chmod(file, 0o600);
			expect(await findCrashReport({ dataDir: dir, owner: OWNER })).toBeNull();
		}
	);
});

const ZERO_USAGE: RuntimeUsage = {
	cpuPercent: 0,
	memoryBytes: 0,
	memoryLimitBytes: 0,
};

/** A driver whose game exits with code 1 right after launch. */
class CrashingDriver implements RuntimeDriver {
	readonly kind = "process" as const;
	attach(): Promise<GameHandle | null> {
		return Promise.resolve(null);
	}
	exec(): Promise<{ code: number; stderr: string; stdout: string }> {
		return Promise.resolve({ code: 0, stderr: "", stdout: "" });
	}
	install(): Promise<void> {
		return Promise.resolve();
	}
	launch(): Promise<GameHandle> {
		const exited = Promise.resolve(1);
		return Promise.resolve({
			exited,
			kill: () => Promise.resolve(),
			pid: undefined,
			terminate: () => Promise.resolve(),
			write: () => Promise.resolve(),
		} as unknown as GameHandle);
	}
	remove(): Promise<void> {
		return Promise.resolve();
	}
	usage(): Promise<RuntimeUsage> {
		return Promise.resolve(ZERO_USAGE);
	}
}

function crashConfig(): GameRuntimeConfig {
	return {
		autoStart: false,
		container: { capAdd: [], pidsLimit: 2048 },
		cpuLimit: 1,
		dataMountPath: "/data",
		env: {},
		fileOwner: "1000:1000",
		gameId: "tf2",
		image: "x",
		memoryLimitMb: 1024,
		ports: [],
		query: "none",
		startedPattern: "never",
		stopCommand: "quit",
	};
}

describe("GameManager crash report on the state event (v7 P1)", () => {
	test("attaches the report to `crashed` and keeps later events in order", async () => {
		const events: AgentEvent[] = [];
		let release: () => void = () => undefined;
		const game = new GameManager({
			crashReport: () =>
				new Promise((resolve) => {
					release = () =>
						resolve({ excerpt: "boom", path: "crash-1.txt", truncated: false });
				}),
			dataDir: dir,
			driver: new CrashingDriver(),
			emit: (event) => events.push(event),
			stateDir: join(dir, "state"),
			timings: { crashRestartDelayMs: 60_000 },
		});
		const states = () =>
			events.flatMap((event) => (event.event === "state" ? [event] : []));
		await game.applyConfig(crashConfig(), false);
		await game.start();
		await waitFor(() => game.state === "crashed");
		// The crashed event waits for the lookup; a later state waits behind it.
		await game.kill();
		expect(game.state).toBe("stopped");
		expect(states().map((event) => event.state)).toEqual([
			"installing",
			"starting",
		]);
		release();
		await game.settled();
		expect(states().slice(2)).toEqual([
			{
				crashReport: { excerpt: "boom", path: "crash-1.txt", truncated: false },
				event: "state",
				reason: "Game exited unexpectedly (exit code 1)",
				state: "crashed",
			},
			{ event: "state", state: "stopped" },
		]);
	});

	test("no report: the crashed event has no crashReport field", async () => {
		const events: AgentEvent[] = [];
		const game = new GameManager({
			crashReport: () => Promise.resolve(null),
			dataDir: dir,
			driver: new CrashingDriver(),
			emit: (event) => events.push(event),
			stateDir: join(dir, "state"),
			timings: { crashRestartDelayMs: 60_000 },
		});
		await game.applyConfig(crashConfig(), false);
		await game.start();
		await waitFor(() => game.state === "crashed");
		await game.settled();
		const crashed = events.find(
			(event) => event.event === "state" && event.state === "crashed"
		);
		expect(crashed).toBeDefined();
		expect(crashed && "crashReport" in crashed).toBe(false);
		await game.kill();
	});
});

/** Parse params like the RPC dispatcher does. */
function params(input: Record<string, unknown>): ParsedParams<"fs.search"> {
	return FsSearchParamsSchema.parse(input);
}

async function tree(): Promise<void> {
	await mkdir(join(dir, "config", "nested"), { recursive: true });
	await mkdir(join(dir, "world", "region"), { recursive: true });
	await mkdir(join(dir, "plugins"), { recursive: true });
	await writeFile(
		join(dir, "server.properties"),
		"motd=Hello\nlevel-name=world\n"
	);
	await writeFile(
		join(dir, "config", "essentials.yml"),
		"a: 1\r\nMOTD: Welcome\r\n"
	);
	await writeFile(
		join(dir, "config", "nested", "deep.yml"),
		"x\ny\nmotd again\n"
	);
	await writeFile(
		join(dir, "world", "region", "r.0.0.yml"),
		"motd in a skipped dir\n"
	);
	await writeFile(join(dir, "plugins", "Plugin.jar"), "motd inside a jar\n");
	await writeFile(
		join(dir, "plugins", "binary.cfg"),
		Buffer.concat([Buffer.from("motd\n"), Buffer.from([0, 1, 2])])
	);
	await writeFile(join(dir, "notes.txt.alchemy-tmp-1"), "motd internal temp\n");
}

describe("fs.search (v7 P7)", () => {
	const scope = () => ({ owner: () => null, root: dir });

	test("glob vs substring name matching (regular files only)", async () => {
		await tree();
		const glob = await searchFiles(scope(), params({ name: "*.yml" }));
		expect(glob.matches.map((match) => match.path)).toEqual([
			"/config/essentials.yml",
			"/config/nested/deep.yml",
		]);
		const substring = await searchFiles(scope(), params({ name: "ESSENTIAL" }));
		expect(substring.matches).toEqual([
			{ path: "/config/essentials.yml", size: 21 },
		]);
		// A directory name never matches; `config` is only a directory here.
		const dirs = await searchFiles(scope(), params({ name: "config" }));
		expect(dirs.matches).toEqual([]);
		expect(glob.truncated).toBe(false);
		expect(glob.scanned).toBeGreaterThan(5);
	});

	test("content search: line numbers, case, previews and skips", async () => {
		await tree();
		const result = await searchFiles(scope(), params({ content: "motd" }));
		expect(result.matches).toEqual([
			{ line: 1, path: "/server.properties", preview: "motd=Hello", size: 28 },
			{
				line: 2,
				path: "/config/essentials.yml",
				preview: "MOTD: Welcome",
				size: 21,
			},
			{
				line: 3,
				path: "/config/nested/deep.yml",
				preview: "motd again",
				size: 15,
			},
		]);
		const sensitive = await searchFiles(
			scope(),
			params({ caseSensitive: true, content: "MOTD" })
		);
		expect(sensitive.matches.map((match) => match.path)).toEqual([
			"/config/essentials.yml",
		]);
		// Skipped dirs are searched on request.
		const all = await searchFiles(
			scope(),
			params({ content: "skipped dir", includeSkipped: true })
		);
		expect(all.matches.map((match) => match.path)).toEqual([
			"/world/region/r.0.0.yml",
		]);
		// Name and content must both match.
		const both = await searchFiles(
			scope(),
			params({ content: "motd", name: "*.properties" })
		);
		expect(both.matches.map((match) => match.path)).toEqual([
			"/server.properties",
		]);
		expect(RpcMethods["fs.search"].result.parse(result)).toEqual(result);
	});

	test("caps matches per file, trims long previews and honours maxFileBytes", async () => {
		const lines = Array.from({ length: 9 }, (_, i) => `needle ${i}`);
		await writeFile(join(dir, "many.txt"), `${lines.join("\n")}\n`);
		const long = `${"x".repeat(5000)}needle${"y".repeat(5000)}`;
		await writeFile(join(dir, "long.txt"), long);
		const result = await searchFiles(scope(), params({ content: "needle" }));
		const many = result.matches.filter((m) => m.path === "/many.txt");
		expect(many).toHaveLength(FILE_SEARCH_MAX_MATCHES_PER_FILE);
		expect(many.map((m) => m.line)).toEqual([1, 2, 3, 4, 5]);
		const longMatch = result.matches.find((m) => m.path === "/long.txt");
		expect(longMatch?.preview).toContain("needle");
		expect(longMatch?.preview?.length).toBeLessThanOrEqual(200);
		expect(longMatch?.preview?.startsWith("…")).toBe(true);
		expect(RpcMethods["fs.search"].result.safeParse(result).success).toBe(true);
		const small = await searchFiles(
			scope(),
			params({ content: "needle", maxFileBytes: 100 })
		);
		expect([...new Set(small.matches.map((m) => m.path))]).toEqual([
			"/many.txt",
		]);
	});

	test("symlinks are neither followed nor content-matched", async () => {
		await writeFile(join(dir, "real.txt"), "root here\n");
		await symlink("/etc", join(dir, "etc-link"));
		await symlink("/etc/passwd", join(dir, "passwd-link"));
		const result = await searchFiles(scope(), params({ content: "root" }));
		expect(result.matches.map((m) => m.path)).toEqual(["/real.txt"]);
		const named = await searchFiles(scope(), params({ name: "passwd" }));
		expect(named.matches).toEqual([]);
	});

	test("grep never reads through an intermediate dir swapped for a symlink", async () => {
		const outside = await tempDir();
		try {
			await writeFile(join(outside.dir, "x"), "needle outside\n");
			await mkdir(join(dir, "cfg"));
			await writeFile(join(dir, "cfg", "x"), "needle inside\n");
			const root = await realpath(dir);
			const grep = (files: string[]) =>
				runFsRead<SearchGrep>(null, {
					caseSensitive: false,
					deadline: Date.now() + 5000,
					files,
					maxFileBytes: 1024,
					maxMatches: 10,
					maxMatchesPerFile: 5,
					needle: "needle",
					op: "searchGrep",
					root,
					sniffBytes: 512,
					windowChars: 200,
				});
			const inside = await grep([join(root, "cfg", "x")]);
			expect(inside.hits).toEqual([
				{ file: 0, line: 1, text: "needle inside" },
			]);
			// The game swaps `cfg/` for a symlink between walk and grep.
			await rm(join(dir, "cfg"), { recursive: true });
			await symlink(outside.dir, join(dir, "cfg"));
			const swapped = await grep([join(root, "cfg", "x")]);
			expect(swapped).toEqual({ hits: [], truncated: false });
			// The walk does not list the swapped-in directory either.
			const walk = await runFsRead<SearchWalk>(null, {
				deadline: Date.now() + 5000,
				dir: join(root, "cfg"),
				hide: [],
				maxEntries: 100,
				op: "searchWalk",
				rel: "cfg",
				skipDirs: [],
			});
			expect(walk.files).toEqual([]);
		} finally {
			await outside.cleanup();
		}
	});

	test("root uses fs.list path rules", async () => {
		await tree();
		const scoped = await searchFiles(
			scope(),
			params({ name: "*.yml", root: "/config/nested" })
		);
		expect(scoped.matches.map((m) => m.path)).toEqual([
			"/config/nested/deep.yml",
		]);
		await expect(
			searchFiles(scope(), params({ name: "x", root: "../etc" }))
		).rejects.toMatchObject({ code: "invalid_path" });
		await expect(
			searchFiles(scope(), params({ name: "x", root: "server.properties" }))
		).rejects.toMatchObject({ code: "invalid_path" });
	});

	test("stops at maxResults, the entry limit and the time budget", async () => {
		await tree();
		const limited = await searchFiles(
			scope(),
			params({ maxResults: 1, name: "*.yml" })
		);
		expect(limited.matches).toHaveLength(1);
		expect(limited.truncated).toBe(true);
		const entries = await searchFiles(scope(), params({ name: "*" }), {
			maxEntries: 2,
			timeBudgetMs: 5000,
		});
		expect(entries).toMatchObject({ scanned: 2, truncated: true });
		const budget = await searchFiles(scope(), params({ content: "motd" }), {
			maxEntries: 20_000,
			timeBudgetMs: 0,
		});
		expect(budget.truncated).toBe(true);
		expect(budget.matches).toEqual([]);
		expect(RpcMethods["fs.search"].result.parse(budget)).toEqual(budget);
	});

	test.if(rootTestMode())(
		"walks as the game's file owner (root only)",
		async () => {
			await chmod(dir, 0o755);
			await mkdir(join(dir, "private"), { mode: 0o700 });
			await writeFile(join(dir, "private", "secret.txt"), "motd secret\n");
			await writeFile(join(dir, "open.txt"), "motd open\n");
			const result = await searchFiles(
				{ owner: () => OWNER, root: dir },
				params({ content: "motd" })
			);
			expect(result.matches.map((m) => m.path)).toEqual(["/open.txt"]);
		}
	);

	test("is allowed while the host shuts down (read-only)", () => {
		expect(SHUTDOWN_ALLOWED_METHODS.has("fs.search")).toBe(true);
	});
});

describe("AGENT_ENV_KEYS (v7 M14)", () => {
	test("lists every variable parseAgentConfig reads", () => {
		expect([...AGENT_ENV_KEYS].sort()).toEqual([
			"AGENT_ALLOW_INSECURE_BACKUP_URLS",
			"AGENT_BACKUP_DIR",
			"AGENT_CONTROL_PLANE_URL",
			"AGENT_DATA_DIR",
			"AGENT_E2E_PID_FILE",
			"AGENT_LOG_LEVEL",
			"AGENT_METADATA_URL",
			"AGENT_PROCESS_COMMAND",
			"AGENT_REQUIRE_IMAGE_DIGEST",
			"AGENT_RUNTIME",
			"AGENT_SERVER_ID",
			"AGENT_SFTP_HOST_KEY_DIR",
			"AGENT_STATE_DIR",
			"AGENT_STATS_INTERVAL_MS",
			"AGENT_TOKEN",
			"NODE_ENV",
		]);
	});
});

describe("players cache invalidation", () => {
	test("a console command makes the next list query the game", async () => {
		let queries = 0;
		const tracker = new PlayerTracker({
			cacheMs: 60_000,
			config: () => null,
			emit: () => undefined,
			game: {
				console: {} as never,
				sendCommand: () => Promise.resolve(),
				state: "stopped",
			} as never,
			runtime: { exec: () => Promise.reject(new Error("x")), kind: "process" },
		});
		const list = async () => {
			queries += 1;
			return await tracker.list();
		};
		const first = await list();
		expect(await tracker.list()).toBe(first);
		tracker.invalidate();
		const second = await list();
		expect(second).not.toBe(first);
		expect(await tracker.list()).toBe(second);
		expect(queries).toBe(2);
	});
});
