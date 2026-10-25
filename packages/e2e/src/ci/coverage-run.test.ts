import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { YAML } from "bun";

import { COVERAGE_SUITES, coverageArgs, selectSuites } from "./coverage-run";
import { loadFloors } from "./coverage-summary";

const CI_YML = join(import.meta.dir, "../../../../.github/workflows/ci.yml");

describe("bun run coverage", () => {
	test("runs the same suites, directories and args as ci.yml's coverage job", async () => {
		const ci = YAML.parse(await readFile(CI_YML, "utf8")) as {
			jobs: {
				coverage: {
					strategy: {
						matrix: { include: { args: string; dir: string; name: string }[] };
					};
				};
			};
		};
		const matrix = ci.jobs.coverage.strategy.matrix.include;
		expect(
			COVERAGE_SUITES.map((suite) => ({
				args: suite.args.join(" "),
				dir: suite.dir,
				name: suite.name,
			}))
		).toEqual(
			matrix.map(({ args, dir, name }) => ({ args: args.trim(), dir, name }))
		);
	});

	test("every suite has a floor, and the server runs with REQUIRE_MONGO=1", () => {
		const floors = loadFloors();
		for (const suite of COVERAGE_SUITES) {
			expect(floors.suites[suite.name]).toBeDefined();
		}
		expect(
			COVERAGE_SUITES.find((s) => s.name === "server")?.env?.REQUIRE_MONGO
		).toBe("1");
	});

	test("writes lcov per suite into the summary layout", () => {
		const web = COVERAGE_SUITES.find((s) => s.name === "web");
		if (!web) {
			throw new Error("web suite missing");
		}
		expect(coverageArgs(web, "/out")).toEqual([
			"test",
			"src/lib",
			"src/app",
			"--coverage",
			"--coverage-reporter=lcov",
			"--coverage-dir=/out/coverage-web",
		]);
	});

	test("--only selects suites and rejects unknown names", () => {
		expect(selectSuites(undefined)).toHaveLength(4);
		expect(selectSuites("web, server").map((s) => s.name)).toEqual([
			"server",
			"web",
		]);
		expect(() => selectSuites("server,nope")).toThrow("unknown suite");
	});
});
