/**
 * Coverage tables (v6 TEST-4, v7 M12 ratchet). Reads every
 * `<dir>/coverage-<suite>/lcov.info` (the layout `actions/download-artifact`
 * produces for `coverage-<suite>` artifacts, and the one `bun run coverage`
 * writes) and prints:
 *
 * - a Markdown table of line and function coverage per suite (raw totals);
 * - the floors table: totals recomputed WITHOUT each suite's excluded files
 *   (`coverage-floors.json`), against the suite's floor, with the delta.
 *
 * Below a floor it warns; it exits non-zero only with `--enforce` (a
 * missing report then fails too). A missing or unreadable report is a row,
 * never a crash.
 *
 *   bun packages/e2e/src/ci/coverage-summary.ts coverage >> "$GITHUB_STEP_SUMMARY"
 *   bun packages/e2e/src/ci/coverage-summary.ts coverage --enforce
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { Glob } from "bun";
import { z } from "zod";

export interface CoverageTotals {
	functionsFound: number;
	functionsHit: number;
	linesFound: number;
	linesHit: number;
}

export interface SuiteCoverage {
	suite: string;
	totals: CoverageTotals | null;
}

export interface FileCoverage {
	file: string;
	totals: CoverageTotals;
}

const ARTIFACT_PREFIX = "coverage-";
const LEADING_DOT_SLASH = /^\.\//;
const PERCENT = 100;
const COUNTERS = {
	FNF: "functionsFound",
	FNH: "functionsHit",
	LF: "linesFound",
	LH: "linesHit",
} as const satisfies Record<string, keyof CoverageTotals>;

/** Sums the LF/LH and FNF/FNH records of an lcov tracefile. */
export function parseLcov(text: string): CoverageTotals {
	const totals: CoverageTotals = {
		functionsFound: 0,
		functionsHit: 0,
		linesFound: 0,
		linesHit: 0,
	};
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		const colon = line.indexOf(":");
		if (colon <= 0) {
			continue;
		}
		const key = line.slice(0, colon);
		if (!Object.hasOwn(COUNTERS, key)) {
			continue;
		}
		const value = Number(line.slice(colon + 1));
		if (Number.isFinite(value)) {
			totals[COUNTERS[key as keyof typeof COUNTERS]] += value;
		}
	}
	return totals;
}

const emptyTotals = (): CoverageTotals => ({
	functionsFound: 0,
	functionsHit: 0,
	linesFound: 0,
	linesHit: 0,
});

/**
 * Per-file counters of an lcov tracefile (one `SF:` record each). A file
 * listed twice (several test processes) is summed into one entry.
 */
export function parseLcovFiles(text: string): FileCoverage[] {
	const files = new Map<string, CoverageTotals>();
	let current: CoverageTotals | null = null;
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("SF:")) {
			const file = line.slice(3).replace(LEADING_DOT_SLASH, "");
			current = files.get(file) ?? emptyTotals();
			files.set(file, current);
			continue;
		}
		if (line === "end_of_record") {
			current = null;
			continue;
		}
		if (current) {
			const record = parseLcov(line);
			current.functionsFound += record.functionsFound;
			current.functionsHit += record.functionsHit;
			current.linesFound += record.linesFound;
			current.linesHit += record.linesHit;
		}
	}
	return [...files].map(([file, totals]) => ({ file, totals }));
}

/** Sum of `files` whose path matches none of the `exclude` globs. */
export function totalsWithout(
	files: readonly FileCoverage[],
	exclude: readonly string[]
): { excluded: string[]; totals: CoverageTotals } {
	const globs = exclude.map((pattern) => new Glob(pattern));
	const totals = emptyTotals();
	const excluded: string[] = [];
	for (const { file, totals: counters } of files) {
		if (globs.some((glob) => glob.match(file))) {
			excluded.push(file);
			continue;
		}
		totals.functionsFound += counters.functionsFound;
		totals.functionsHit += counters.functionsHit;
		totals.linesFound += counters.linesFound;
		totals.linesHit += counters.linesHit;
	}
	return { excluded, totals };
}

/** "83.4% (1234 / 1480)", or "n/a" when nothing was instrumented. */
export function formatRatio(hit: number, found: number): string {
	if (found === 0) {
		return "n/a";
	}
	return `${((hit / found) * PERCENT).toFixed(1)}% (${hit} / ${found})`;
}

/** Markdown table, one row per suite, sorted by name. */
export function coverageTable(suites: readonly SuiteCoverage[]): string {
	const rows = [...suites]
		.sort((a, b) => a.suite.localeCompare(b.suite))
		.map(({ suite, totals }) =>
			totals
				? `| ${suite} | ${formatRatio(totals.linesHit, totals.linesFound)} | ${formatRatio(totals.functionsHit, totals.functionsFound)} |`
				: `| ${suite} | no report | no report |`
		);
	return [
		"## Coverage",
		"",
		"Informational (not a required check).",
		"",
		"| Suite | Lines | Functions |",
		"| --- | --- | --- |",
		...(rows.length > 0 ? rows : ["| (none) | no report | no report |"]),
		"",
	].join("\n");
}

function suiteDirs(root: string): string[] {
	if (!existsSync(root)) {
		return [];
	}
	return readdirSync(root).filter(
		(entry) =>
			entry.startsWith(ARTIFACT_PREFIX) &&
			statSync(join(root, entry)).isDirectory()
	);
}

function lcovText(root: string, entry: string): string | null {
	const file = join(root, entry, "lcov.info");
	return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** Every `coverage-<suite>` directory under `root` with its parsed report. */
export function readCoverageDir(root: string): SuiteCoverage[] {
	return suiteDirs(root).map((entry) => {
		const text = lcovText(root, entry);
		return {
			suite: entry.slice(ARTIFACT_PREFIX.length),
			totals: text === null ? null : parseLcov(text),
		};
	});
}

/** Like `readCoverageDir`, with per-file counters (for exclusions). */
export function readCoverageFiles(
	root: string
): { files: FileCoverage[] | null; suite: string }[] {
	return suiteDirs(root).map((entry) => {
		const text = lcovText(root, entry);
		return {
			files: text === null ? null : parseLcovFiles(text),
			suite: entry.slice(ARTIFACT_PREFIX.length),
		};
	});
}

// ---------------------------------------------------------------------------
// Floors (v7 M12 ratchet)
// ---------------------------------------------------------------------------

const PercentSchema = z.number().min(0).max(PERCENT);

export const CoverageFloorsSchema = z.object({
	$comment: z.string().optional(),
	suites: z.record(
		z.string(),
		z.object({
			exclude: z.array(
				z.object({ glob: z.string().min(1), reason: z.string().min(1) })
			),
			funcs: PercentSchema,
			lines: PercentSchema,
		})
	),
});
export type CoverageFloors = z.infer<typeof CoverageFloorsSchema>;

export const DEFAULT_FLOORS_PATH = join(
	import.meta.dir,
	"coverage-floors.json"
);

export function loadFloors(path = DEFAULT_FLOORS_PATH): CoverageFloors {
	return CoverageFloorsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export interface FloorCheck {
	/** Excluded files that were present in the report. */
	excluded: string[];
	floor: { funcs: number; lines: number };
	/** Percentages after exclusions; null without a report. */
	funcs: number | null;
	lines: number | null;
	ok: boolean;
	suite: string;
}

const percent = (hit: number, found: number): number | null =>
	found === 0 ? null : (hit / found) * PERCENT;

/**
 * One check per suite with a floor, totals recomputed without its excluded
 * files. A suite without a report, or with nothing instrumented, is not ok.
 */
export function checkFloors(
	summary: readonly { files: readonly FileCoverage[] | null; suite: string }[],
	floors: CoverageFloors
): FloorCheck[] {
	return Object.entries(floors.suites)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([suite, floor]) => {
			const files = summary.find((entry) => entry.suite === suite)?.files;
			if (!files) {
				return {
					excluded: [],
					floor: { funcs: floor.funcs, lines: floor.lines },
					funcs: null,
					lines: null,
					ok: false,
					suite,
				};
			}
			const { excluded, totals } = totalsWithout(
				files,
				floor.exclude.map((entry) => entry.glob)
			);
			const lines = percent(totals.linesHit, totals.linesFound);
			const funcs = percent(totals.functionsHit, totals.functionsFound);
			return {
				excluded,
				floor: { funcs: floor.funcs, lines: floor.lines },
				funcs,
				lines,
				ok:
					lines !== null &&
					funcs !== null &&
					lines >= floor.lines &&
					funcs >= floor.funcs,
				suite,
			};
		});
}

function cell(value: number | null, floor: number): string {
	if (value === null) {
		return `no report | ${floor.toFixed(1)}% | n/a`;
	}
	const delta = value - floor;
	const sign = delta >= 0 ? "+" : "";
	return `${value.toFixed(1)}% | ${floor.toFixed(1)}% | ${sign}${delta.toFixed(1)}`;
}

/** Markdown table: coverage after exclusions, floor and delta per suite. */
export function floorsTable(checks: readonly FloorCheck[]): string {
	return [
		"## Coverage floors",
		"",
		"Totals without the excluded files (packages/e2e/src/ci/coverage-floors.json).",
		"",
		"| Suite | Lines | Floor | Δ | Functions | Floor | Δ | Status | Excluded |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
		...checks.map(
			(check) =>
				`| ${check.suite} | ${cell(check.lines, check.floor.lines)} | ${cell(check.funcs, check.floor.funcs)} | ${check.ok ? "ok" : "BELOW"} | ${check.excluded.length} |`
		),
		"",
	].join("\n");
}

/** Non-empty when a check failed: one warning line per failing suite. */
export function floorWarnings(checks: readonly FloorCheck[]): string[] {
	return checks
		.filter((check) => !check.ok)
		.map((check) =>
			check.lines === null || check.funcs === null
				? `${check.suite}: no coverage report`
				: `${check.suite}: lines ${check.lines.toFixed(1)}% (floor ${check.floor.lines}%), functions ${check.funcs.toFixed(1)}% (floor ${check.floor.funcs}%)`
		);
}

/** The CLI: both tables, warnings on stderr; exit 1 only with `--enforce`. */
export function summarize(
	root: string,
	options: { enforce: boolean; floorsPath?: string }
): { exitCode: number; output: string; warnings: string[] } {
	const checks = checkFloors(
		readCoverageFiles(root),
		loadFloors(options.floorsPath)
	);
	const warnings = floorWarnings(checks);
	return {
		exitCode: options.enforce && warnings.length > 0 ? 1 : 0,
		output: `${coverageTable(readCoverageDir(root))}\n${floorsTable(checks)}`,
		warnings,
	};
}

function argValue(args: readonly string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const root =
		args.find(
			(arg, i) => !(arg.startsWith("--") || args[i - 1] === "--floors")
		) ?? "coverage";
	const result = summarize(root, {
		enforce: args.includes("--enforce"),
		floorsPath: argValue(args, "--floors"),
	});
	process.stdout.write(result.output);
	for (const warning of result.warnings) {
		process.stderr.write(`coverage below floor: ${warning}\n`);
	}
	process.exitCode = result.exitCode;
}
