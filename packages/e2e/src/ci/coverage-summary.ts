/**
 * Coverage table for the CI step summary (v6 TEST-4). Reads every
 * `<dir>/<artifact>/lcov.info` (the layout `actions/download-artifact`
 * produces for `coverage-<suite>` artifacts) and prints a Markdown table of
 * line and function coverage per suite. Informational only: it never fails
 * on low numbers, and a missing or unreadable report becomes a row saying so.
 *
 *   bun packages/e2e/src/ci/coverage-summary.ts coverage >> "$GITHUB_STEP_SUMMARY"
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

const ARTIFACT_PREFIX = "coverage-";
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

/** Every `coverage-<suite>` directory under `root` with its parsed report. */
export function readCoverageDir(root: string): SuiteCoverage[] {
	if (!existsSync(root)) {
		return [];
	}
	return readdirSync(root)
		.filter(
			(entry) =>
				entry.startsWith(ARTIFACT_PREFIX) &&
				statSync(join(root, entry)).isDirectory()
		)
		.map((entry) => {
			const suite = entry.slice(ARTIFACT_PREFIX.length);
			const file = join(root, entry, "lcov.info");
			return {
				suite,
				totals: existsSync(file) ? parseLcov(readFileSync(file, "utf8")) : null,
			};
		});
}

if (import.meta.main) {
	const root = process.argv[2] ?? "coverage";
	process.stdout.write(coverageTable(readCoverageDir(root)));
}
