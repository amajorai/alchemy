import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	coverageTable,
	formatRatio,
	parseLcov,
	readCoverageDir,
} from "./coverage-summary";

const LCOV = [
	"TN:",
	"SF:src/a.ts",
	"FNF:4",
	"FNH:3",
	"DA:1,1",
	"LF:10",
	"LH:8",
	"end_of_record",
	"SF:src/b.ts",
	"FNF:2",
	"FNH:0",
	"LF:10",
	"LH:2",
	"end_of_record",
	"",
].join("\n");

describe("coverage summary", () => {
	test("sums line and function counters across files", () => {
		expect(parseLcov(LCOV)).toEqual({
			functionsFound: 6,
			functionsHit: 3,
			linesFound: 20,
			linesHit: 10,
		});
	});

	test("ignores junk and formats ratios", () => {
		expect(parseLcov("LF:abc\nnot a record\n:5\n")).toEqual({
			functionsFound: 0,
			functionsHit: 0,
			linesFound: 0,
			linesHit: 0,
		});
		expect(formatRatio(1, 3)).toBe("33.3% (1 / 3)");
		expect(formatRatio(0, 0)).toBe("n/a");
	});

	test("one row per downloaded artifact; a missing report is a row, not a failure", async () => {
		const root = await mkdtemp(join(tmpdir(), "coverage-summary-"));
		try {
			await mkdir(join(root, "coverage-server"));
			await writeFile(join(root, "coverage-server", "lcov.info"), LCOV);
			await mkdir(join(root, "coverage-agent"));
			await mkdir(join(root, "unrelated"));
			const table = coverageTable(readCoverageDir(root));
			expect(table).toContain("| Suite | Lines | Functions |");
			expect(table).toContain("| agent | no report | no report |");
			expect(table).toContain("| server | 50.0% (10 / 20) | 50.0% (3 / 6) |");
			expect(table).not.toContain("unrelated");
			expect(table.indexOf("agent")).toBeLessThan(table.indexOf("server"));
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});

	test("an absent directory gives an empty table", () => {
		expect(coverageTable(readCoverageDir("/nonexistent-coverage"))).toContain(
			"| (none) |"
		);
	});
});
