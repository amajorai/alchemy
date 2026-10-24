import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { YAML } from "bun";

const WORKFLOWS = join(import.meta.dir, "../../../../.github/workflows");

interface Step {
	name?: string;
	run?: string;
	uses?: string;
}
interface Job {
	if?: string;
	steps?: Step[];
}
interface Workflow {
	concurrency?: { group?: string };
	jobs: Record<string, Job | undefined>;
	on: { pull_request?: { types?: string[] } };
}

const load = async (file: string): Promise<Workflow> =>
	YAML.parse(await readFile(join(WORKFLOWS, file), "utf8")) as Workflow;

const REQUIRED_JOBS = ["lint", "typecheck", "unit", "agent-root", "build"];

describe("ci.yml fails closed", () => {
	test("a label event never triggers ci.yml (would mark required checks Skipped)", async () => {
		const ci = await load("ci.yml");
		expect(ci.on.pull_request?.types).not.toContain("labeled");
		expect(ci.concurrency?.group ?? "").not.toContain("labeled");
	});

	test("required jobs are never skipped by event action, and e2e is not here", async () => {
		const ci = await load("ci.yml");
		for (const name of REQUIRED_JOBS) {
			expect(ci.jobs[name]).toBeDefined();
			expect(ci.jobs[name]?.if ?? "").not.toContain("event.action");
		}
		expect(ci.jobs.e2e).toBeUndefined();
	});

	test("agent-root installs and checks every binary the agent suite spawns", async () => {
		const ci = await load("ci.yml");
		const runs = (ci.jobs["agent-root"]?.steps ?? [])
			.map((step) => step.run ?? "")
			.join("\n");
		for (const pkg of ["git", "zip", "unzip", "python3", "procps"]) {
			expect(runs).toMatch(new RegExp(`apt-get install[^\\n]*\\b${pkg}\\b`));
		}
		for (const bin of ["zip", "unzip", "python3", "pgrep", "pkill", "tar"]) {
			expect(runs).toMatch(new RegExp(`for bin in [^\\n]*\\b${bin}\\b`));
		}
	});
});

describe("e2e.yml", () => {
	test("owns the label trigger and re-runs on new pushes", async () => {
		const e2e = await load("e2e.yml");
		expect(e2e.on.pull_request?.types).toEqual(
			expect.arrayContaining(["labeled", "synchronize"])
		);
		expect(Object.keys(e2e.jobs)).toEqual(["e2e"]);
		expect(e2e.jobs.e2e?.if).toContain("'e2e'");
	});
});
