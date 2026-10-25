/**
 * v7 M9: fixed sleeps in tests are capped by a committed budget.
 *
 *   bun scripts/test-sleep-budget.ts    print the count per file; exit 1 over budget
 *
 * Counts `sleep(` calls (`Bun.sleep(`, a local `sleep(` helper, its
 * definition) in every file under `apps/*\/test/` and in
 * `packages/*\/{src,test}/**\/*.test.ts`. Tests should wait with a deadline
 * poll or fake timers instead; when a sleep is removed, lower `budget` in
 * scripts/test-sleep-budget.json so it cannot come back.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const ROOT = join(import.meta.dir, "..");
export const BUDGET_FILE = join(import.meta.dir, "test-sleep-budget.json");

/** `sleep(` as a call or definition name (`Bun.sleep(`, `sleep(`, not `asleep(`). */
const SLEEP_CALL = /\bsleep\(/g;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(["node_modules", ".turbo", "dist", "coverage"]);

/** Number of sleep calls in a source text. */
export const countSleeps = (text: string): number =>
	text.match(SLEEP_CALL)?.length ?? 0;

const walk = (dir: string, accept: (file: string) => boolean): string[] => {
	if (!existsSync(dir)) {
		return [];
	}
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIPPED_DIRS.has(entry.name)) {
			continue;
		}
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...walk(path, accept));
		} else if (entry.isFile() && accept(entry.name)) {
			files.push(path);
		}
	}
	return files;
};

const subdirs = (dir: string): string[] =>
	existsSync(dir)
		? readdirSync(dir)
				.map((name) => join(dir, name))
				.filter((path) => statSync(path).isDirectory())
		: [];

/** The files the budget covers, relative to `root`. */
export const sleepBudgetFiles = (root: string = ROOT): string[] => {
	const files = [
		...subdirs(join(root, "apps")).flatMap((app) =>
			walk(join(app, "test"), (name) => SOURCE_FILE.test(name))
		),
		...subdirs(join(root, "packages")).flatMap((pkg) =>
			["src", "test"].flatMap((dir) =>
				walk(join(pkg, dir), (name) => TEST_FILE.test(name))
			)
		),
	];
	return files.map((file) => relative(root, file)).sort();
};

export interface SleepCount {
	readonly byFile: Record<string, number>;
	readonly total: number;
}

export const countRepoSleeps = (root: string = ROOT): SleepCount => {
	const byFile: Record<string, number> = {};
	let total = 0;
	for (const file of sleepBudgetFiles(root)) {
		const count = countSleeps(readFileSync(join(root, file), "utf8"));
		if (count > 0) {
			byFile[file] = count;
			total += count;
		}
	}
	return { byFile, total };
};

export const readBudget = (file: string = BUDGET_FILE): number => {
	const parsed = JSON.parse(readFileSync(file, "utf8")) as { budget?: unknown };
	if (
		typeof parsed.budget !== "number" ||
		!Number.isInteger(parsed.budget) ||
		parsed.budget < 0
	) {
		throw new Error(`${file}: "budget" must be a non-negative integer`);
	}
	return parsed.budget;
};

export const formatSleepReport = (count: SleepCount, budget: number): string =>
	[
		...Object.entries(count.byFile).map(
			([file, n]) => `${String(n).padStart(3)}  ${file}`
		),
		`${count.total} sleep(s) in tests; budget ${budget}${count.total > budget ? " (OVER BUDGET: use deadline polling or fake timers)" : ""}`,
	].join("\n");

if (import.meta.main) {
	const count = countRepoSleeps();
	const budget = readBudget();
	const over = count.total > budget;
	(over ? console.error : console.log)(formatSleepReport(count, budget));
	process.exit(over ? 1 : 0);
}
