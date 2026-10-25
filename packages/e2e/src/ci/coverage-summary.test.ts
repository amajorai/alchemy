import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	checkFloors,
	coverageTable,
	floorsTable,
	floorWarnings,
	formatRatio,
	loadFloors,
	parseLcov,
	parseLcovFiles,
	readCoverageDir,
	summarize,
	totalsWithout,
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

describe("coverage floors (v7 M12 ratchet)", () => {
	const floors = {
		suites: {
			agent: { exclude: [], funcs: 50, lines: 50 },
			server: {
				exclude: [{ glob: "src/b.ts", reason: "test" }],
				funcs: 70,
				lines: 75,
			},
		},
	};

	test("per-file counters, summed when a file appears twice", () => {
		const files = parseLcovFiles(
			`${LCOV}SF:./src/a.ts\nLF:2\nLH:2\nend_of_record\n`
		);
		expect(files).toEqual([
			{
				file: "src/a.ts",
				totals: {
					functionsFound: 4,
					functionsHit: 3,
					linesFound: 12,
					linesHit: 10,
				},
			},
			{
				file: "src/b.ts",
				totals: {
					functionsFound: 2,
					functionsHit: 0,
					linesFound: 10,
					linesHit: 2,
				},
			},
		]);
		expect(totalsWithout(files, ["src/b.*"]).excluded).toEqual(["src/b.ts"]);
	});

	test("exclusions are removed before comparing with the floor", () => {
		const files = parseLcovFiles(LCOV);
		// Checks come sorted by suite name.
		const checks = checkFloors(
			[
				{ files, suite: "server" },
				{ files: null, suite: "agent" },
			],
			floors
		);
		const [agent, server] = checks;
		// Without src/b.ts: lines 8/10 = 80%, functions 3/4 = 75%.
		expect(server).toMatchObject({
			excluded: ["src/b.ts"],
			funcs: 75,
			lines: 80,
			ok: true,
		});
		expect(agent).toMatchObject({ lines: null, ok: false });
		const table = floorsTable(checks);
		expect(table).toContain(
			"| server | 80.0% | 75.0% | +5.0 | 75.0% | 70.0% | +5.0 | ok | 1 |"
		);
		expect(table).toContain("| agent | no report | 50.0% | n/a");
		expect(floorWarnings(checks)).toEqual(["agent: no coverage report"]);
	});

	test("warns by default, fails only with --enforce", async () => {
		const root = await mkdtemp(join(tmpdir(), "coverage-floors-"));
		try {
			await mkdir(join(root, "coverage-server"));
			await writeFile(join(root, "coverage-server", "lcov.info"), LCOV);
			const floorsPath = join(root, "floors.json");
			await writeFile(
				floorsPath,
				JSON.stringify({
					suites: { server: { exclude: [], funcs: 99, lines: 99 } },
				})
			);
			const warn = summarize(root, { enforce: false, floorsPath });
			expect(warn.exitCode).toBe(0);
			expect(warn.warnings).toHaveLength(1);
			expect(warn.output).toContain("## Coverage floors");
			expect(warn.output).toContain("BELOW");
			expect(summarize(root, { enforce: true, floorsPath }).exitCode).toBe(1);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});

	test("the committed floors file parses and every exclusion has a reason", () => {
		const committed = loadFloors();
		expect(Object.keys(committed.suites).sort()).toEqual([
			"agent",
			"server",
			"shared",
			"web",
		]);
		for (const suite of Object.values(committed.suites)) {
			for (const entry of suite.exclude) {
				expect(entry.reason.length).toBeGreaterThan(10);
			}
		}
	});
});
