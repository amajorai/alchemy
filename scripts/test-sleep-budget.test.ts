import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	countRepoSleeps,
	countSleeps,
	formatSleepReport,
	readBudget,
	sleepBudgetFiles,
} from "./test-sleep-budget";

const write = (root: string, file: string, text: string) => {
	const path = join(root, file);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
};

describe("test sleep budget", () => {
	test("counts Bun.sleep, helper calls and definitions, not look-alikes", () => {
		expect(
			countSleeps(
				[
					"await Bun.sleep(5);",
					"const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
					"await sleep(20);",
					"function sleep(ms) {}",
					"asleep(1); sleepy(2); // sleep 3",
				].join("\n")
			)
		).toBe(3);
	});

	test("covers apps/*/test (every file) and packages tests (src and test)", () => {
		const root = mkdtempSync(join(tmpdir(), "sleep-budget-"));
		write(root, "apps/a/test/x.test.ts", "await Bun.sleep(1);");
		write(root, "apps/a/test/helpers/wait.ts", "await Bun.sleep(1);");
		write(root, "apps/a/src/y.ts", "await Bun.sleep(1);");
		write(
			root,
			"packages/p/src/z.test.ts",
			"await Bun.sleep(1); await Bun.sleep(2);"
		);
		write(root, "packages/p/src/z.ts", "await Bun.sleep(1);");
		write(root, "packages/p/test/w.test.ts", "nothing");
		write(root, "packages/p/test/node_modules/q.test.ts", "Bun.sleep(1)");
		expect(sleepBudgetFiles(root)).toEqual([
			"apps/a/test/helpers/wait.ts",
			"apps/a/test/x.test.ts",
			"packages/p/src/z.test.ts",
			"packages/p/test/w.test.ts",
		]);
		const count = countRepoSleeps(root);
		expect(count.total).toBe(4);
		expect(count.byFile).toEqual({
			"apps/a/test/helpers/wait.ts": 1,
			"apps/a/test/x.test.ts": 1,
			"packages/p/src/z.test.ts": 2,
		});
		expect(formatSleepReport(count, 3)).toContain("OVER BUDGET");
		expect(formatSleepReport(count, 4)).not.toContain("OVER BUDGET");
	});

	test("the repository stays within the committed budget", () => {
		const budget = readBudget();
		const count = countRepoSleeps();
		if (count.total > budget) {
			throw new Error(formatSleepReport(count, budget));
		}
		expect(count.total).toBeLessThanOrEqual(budget);
	});
});
