/**
 * `bun run coverage` (v7 M12 ratchet): the local stand-in for ci.yml's
 * coverage jobs while GitHub Actions is unavailable. Runs the server
 * (REQUIRE_MONGO=1, so its Mongo tests really run), agent, shared and web
 * suites with lcov coverage, then prints the coverage table and the floors
 * table (totals without the excluded files of coverage-floors.json, floor,
 * delta). Works offline once the mongod binary is cached (`bun run setup`).
 *
 *   bun run coverage                    # all four suites; warn below a floor
 *   bun run coverage --only server,web  # a subset
 *   bun run coverage --enforce          # exit 1 below a floor
 *   bun run coverage --report-only      # re-print from the last run
 *
 * Reports: coverage/coverage-<suite>/lcov.info and coverage/<suite>.log at
 * the repository root (git-ignored). Exit 1 when a suite's tests fail.
 */
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { REPO_ROOT } from "../stack/config";
import { summarize } from "./coverage-summary";

export interface CoverageSuite {
	/** Extra `bun test` arguments (paths, timeout), as in ci.yml. */
	args: string[];
	dir: string;
	env?: Record<string, string>;
	name: string;
}

/** The suites of ci.yml's coverage matrix, in the same order. */
export const COVERAGE_SUITES: readonly CoverageSuite[] = [
	{
		args: [],
		dir: "apps/server",
		env: { REQUIRE_MONGO: "1" },
		name: "server",
	},
	{ args: ["--timeout", "60000"], dir: "apps/agent", name: "agent" },
	{ args: [], dir: "packages/shared", name: "shared" },
	{ args: ["src/lib", "src/app"], dir: "apps/web", name: "web" },
];

const LOG_TAIL_CHARS = 3000;
const OUT_DIR = join(REPO_ROOT, "coverage");

/** `bun test` argv writing lcov into `outDir/coverage-<suite>`. */
export function coverageArgs(suite: CoverageSuite, outDir: string): string[] {
	return [
		"test",
		...suite.args,
		"--coverage",
		"--coverage-reporter=lcov",
		`--coverage-dir=${join(outDir, `coverage-${suite.name}`)}`,
	];
}

/** Suites named by `--only a,b` (all without it); unknown names throw. */
export function selectSuites(only: string | undefined): CoverageSuite[] {
	if (!only) {
		return [...COVERAGE_SUITES];
	}
	const names = only
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	const unknown = names.filter(
		(name) => !COVERAGE_SUITES.some((suite) => suite.name === name)
	);
	if (unknown.length > 0) {
		throw new Error(
			`unknown suite(s) ${unknown.join(", ")}; pick from ${COVERAGE_SUITES.map((s) => s.name).join(", ")}`
		);
	}
	return COVERAGE_SUITES.filter((suite) => names.includes(suite.name));
}

function runSuite(suite: CoverageSuite, outDir: string): Promise<number> {
	rmSync(join(outDir, `coverage-${suite.name}`), {
		force: true,
		recursive: true,
	});
	const logPath = join(outDir, `${suite.name}.log`);
	const log = createWriteStream(logPath);
	const child = spawn("bun", coverageArgs(suite, outDir), {
		cwd: join(REPO_ROOT, suite.dir),
		env: { ...process.env, ...suite.env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout.pipe(log, { end: false });
	child.stderr.pipe(log, { end: false });
	return new Promise((resolve) => {
		child.once("error", () => resolve(1));
		child.once("close", (code) => {
			log.end(() => resolve(code ?? 1));
		});
	});
}

function argValue(args: readonly string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const suites = selectSuites(argValue(args, "--only"));
	mkdirSync(OUT_DIR, { recursive: true });
	let failed = 0;
	if (!args.includes("--report-only")) {
		for (const suite of suites) {
			const started = performance.now();
			process.stdout.write(`[coverage] ${suite.name}: bun test …\n`);
			const code = await runSuite(suite, OUT_DIR);
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			const logPath = join(OUT_DIR, `${suite.name}.log`);
			if (code === 0) {
				process.stdout.write(
					`[coverage] ${suite.name}: passed in ${seconds}s (${logPath})\n`
				);
				continue;
			}
			failed += 1;
			const tail = readFileSync(logPath, "utf8").slice(-LOG_TAIL_CHARS);
			process.stderr.write(
				`[coverage] ${suite.name}: FAILED (exit ${code}) in ${seconds}s; tail of ${logPath}:\n${tail}\n`
			);
		}
	}
	const result = summarize(OUT_DIR, { enforce: args.includes("--enforce") });
	process.stdout.write(`\n${result.output}`);
	for (const warning of result.warnings) {
		process.stderr.write(`[coverage] below floor: ${warning}\n`);
	}
	if (failed > 0) {
		process.stderr.write(`[coverage] ${failed} suite(s) failed\n`);
		return 1;
	}
	return result.exitCode;
}

if (import.meta.main) {
	process.exitCode = await main();
}
