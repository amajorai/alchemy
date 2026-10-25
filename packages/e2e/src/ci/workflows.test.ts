import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { YAML } from "bun";

import { productionBuildEnv } from "../stack/env";

const GITHUB = join(import.meta.dir, "../../../../.github");
const WORKFLOWS = join(GITHUB, "workflows");

interface Step {
	env?: Record<string, string>;
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
}
interface MatrixEntry {
	cmd?: string;
	dir?: string;
	name?: string;
}
interface Job {
	"continue-on-error"?: boolean;
	env?: Record<string, string>;
	if?: string;
	"runs-on"?: string;
	steps?: Step[];
	strategy?: { matrix?: { include?: MatrixEntry[] } };
}
interface Workflow {
	concurrency?: { group?: string };
	jobs: Record<string, Job | undefined>;
	on: { pull_request?: { types?: string[] } };
}

const load = async (file: string): Promise<Workflow> =>
	YAML.parse(await readFile(join(WORKFLOWS, file), "utf8")) as Workflow;

/**
 * v6 CI-2: the oldest majors whose action.yml runs on Node 24 (each was
 * checked on 2026-10-25). Older majors run on the deprecated Node 20.
 */
const MIN_NODE24_MAJOR: Record<string, number> = {
	"actions/cache": 6,
	"actions/checkout": 7,
	"actions/download-artifact": 8,
	"actions/setup-node": 7,
	"actions/upload-artifact": 7,
	"oven-sh/setup-bun": 2,
};
const OWNED_WORKFLOWS = ["ci.yml", "e2e.yml"];
const SECURITY_MD = /\/SECURITY\.md$/;
const USES = /^([\w.-]+\/[\w.-]+)@v(\d+)$/;

const jobsOf = (workflow: Workflow): [string, Job][] =>
	Object.entries(workflow.jobs).flatMap(([name, job]) =>
		job ? [[name, job] as [string, Job]] : []
	);

const stepsOf = (workflow: Workflow): Step[] =>
	jobsOf(workflow).flatMap(([, job]) => job.steps ?? []);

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
		for (const pkg of [
			"git",
			"zip",
			"unzip",
			"python3",
			"procps",
			"openssh-client",
		]) {
			expect(runs).toMatch(new RegExp(`apt-get install[^\\n]*\\b${pkg}\\b`));
		}
		for (const bin of [
			"zip",
			"unzip",
			"python3",
			"pgrep",
			"pkill",
			"tar",
			"ssh",
		]) {
			expect(runs).toMatch(new RegExp(`for bin in [^\\n]*\\b${bin}\\b`));
		}
	});
});

test("agent-root runs the host-key pin test with REQUIRE_SSH_TESTS=1 (v7 L5b)", async () => {
	const ci = await load("ci.yml");
	const step = (ci.jobs["agent-root"]?.steps ?? []).find((s) =>
		s.run?.includes("test/v7-host-keys.test.ts")
	);
	expect(step?.env?.REQUIRE_SSH_TESTS).toBe("1");
	expect(
		(step as { "working-directory"?: string } | undefined)?.[
			"working-directory"
		]
	).toBe("packages/infra");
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

describe("v6 CI-2 / CI-3: pinned runners and Node 24 action majors", () => {
	test("every job runs on ubuntu-24.04", async () => {
		for (const file of OWNED_WORKFLOWS) {
			for (const [name, job] of jobsOf(await load(file))) {
				expect(`${file}:${name} ${job["runs-on"]}`).toBe(
					`${file}:${name} ubuntu-24.04`
				);
			}
		}
	});

	test("every action is a known Node 24 major", async () => {
		for (const file of OWNED_WORKFLOWS) {
			for (const step of stepsOf(await load(file))) {
				if (!step.uses) {
					continue;
				}
				const match = USES.exec(step.uses);
				expect(match, `${file}: ${step.uses} pins a major`).not.toBeNull();
				const [, action = "", major = "0"] = match ?? [];
				const minimum = MIN_NODE24_MAJOR[action];
				expect(minimum, `${file}: ${action} is in the allowlist`).toBeDefined();
				expect(Number(major)).toBeGreaterThanOrEqual(minimum ?? 0);
			}
		}
	});

	test("dependabot bumps github-actions weekly in one grouped PR", async () => {
		const config = YAML.parse(
			await readFile(join(GITHUB, "dependabot.yml"), "utf8")
		) as {
			updates: {
				directory: string;
				groups?: Record<string, { patterns: string[] }>;
				"package-ecosystem": string;
				schedule: { interval: string };
			}[];
			version: number;
		};
		expect(config.version).toBe(2);
		const actions = config.updates.find(
			(update) => update["package-ecosystem"] === "github-actions"
		);
		expect(actions?.directory).toBe("/");
		expect(actions?.schedule.interval).toBe("weekly");
		const groups = Object.values(actions?.groups ?? {});
		expect(groups).toHaveLength(1);
		expect(groups[0]?.patterns).toEqual(["*"]);
	});
});

describe("v6 B9 / CI-5 / TEST-4: unit lanes and coverage", () => {
	test("shared runs its own test script and fumadocs has a lane", async () => {
		const ci = await load("ci.yml");
		const lanes = ci.jobs.unit?.strategy?.matrix?.include ?? [];
		const lane = (name: string) => lanes.find((entry) => entry.name === name);
		expect(lane("shared")).toMatchObject({
			cmd: "bun run test",
			dir: "packages/shared",
		});
		expect(lane("docs")).toMatchObject({
			cmd: "bun test",
			dir: "apps/fumadocs",
		});
	});

	test("coverage is reported for server, agent, shared and web but never gates", async () => {
		const ci = await load("ci.yml");
		const { coverage } = ci.jobs;
		expect(coverage?.["continue-on-error"]).toBe(true);
		expect(ci.jobs["coverage-summary"]?.["continue-on-error"]).toBe(true);
		expect(
			(coverage?.strategy?.matrix?.include ?? []).map((entry) => entry.name)
		).toEqual(["server", "agent", "shared", "web"]);
		const run = (coverage?.steps ?? [])
			.map((step) => step.run ?? "")
			.join("\n");
		expect(run).toContain("--coverage-reporter=lcov");
		expect(run).not.toContain("coverage-threshold");
		const summary = (ci.jobs["coverage-summary"]?.steps ?? [])
			.map((step) => step.run ?? "")
			.join("\n");
		expect(summary).toContain("GITHUB_STEP_SUMMARY");
		expect(REQUIRED_JOBS).not.toContain("coverage");
	});
});

describe("v6 CI-1 / CI-6: e2e.yml matches the stack", () => {
	test("the production web build inlines the stack's URLs, docs included", async () => {
		const e2e = await load("e2e.yml");
		const build = e2e.jobs.e2e?.steps?.find((step) =>
			step.name?.startsWith("Production web build")
		);
		expect(build?.run).toBe("bun run build");
		expect(build?.env).toEqual(productionBuildEnv());
	});

	test("the failure upload includes the hidden .stack/logs directory", async () => {
		const e2e = await load("e2e.yml");
		const upload = e2e.jobs.e2e?.steps?.find((step) =>
			step.uses?.startsWith("actions/upload-artifact@")
		);
		expect(upload?.with?.["include-hidden-files"]).toBe(true);
		expect(String(upload?.with?.path)).toContain("packages/e2e/.stack/logs");
	});

	test("the steps a local dry run reproduces are present, in order", async () => {
		const e2e = await load("e2e.yml");
		const runs = (e2e.jobs.e2e?.steps ?? []).flatMap((step) =>
			step.run ? [step.run] : []
		);
		const order = [
			"bun install --frozen-lockfile",
			"bun packages/e2e/src/ci/require-mongod.ts",
			"bunx playwright install --with-deps chromium",
			"bun run build",
			"bun run e2e",
		].map((command) => runs.indexOf(command));
		expect(order.every((index) => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(e2e.jobs.e2e?.env?.E2E_WEB_MODE).toBe("start");
	});
});

describe("v7 M14 / M9 / M12: drift checks and the local coverage runner", () => {
	test("lint runs the API reference, env docs and sleep budget checks after Biome", async () => {
		const ci = await load("ci.yml");
		const runs = (ci.jobs.lint?.steps ?? []).flatMap((step) =>
			step.run ? [step.run] : []
		);
		const order = [
			"bunx ultracite check",
			"bun scripts/generate-api-reference.ts --check",
			"bun scripts/check-env-docs.ts",
			"bun test ./scripts/test-sleep-budget.test.ts",
		].map((command) => runs.indexOf(command));
		expect(order.every((index) => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
	});

	test("the e2e-stack lane requires mongod (the dev seed test uses it)", async () => {
		const ci = await load("ci.yml");
		const lane = (ci.jobs.unit?.strategy?.matrix?.include ?? []).find(
			(entry) => entry.name === "e2e-stack"
		) as (MatrixEntry & { mongo?: boolean }) | undefined;
		expect(lane?.mongo).toBe(true);
	});

	test("the coverage summary prints floors but never enforces them in CI", async () => {
		const ci = await load("ci.yml");
		const summary = (ci.jobs["coverage-summary"]?.steps ?? [])
			.map((step) => step.run ?? "")
			.join("\n");
		expect(summary).toContain("coverage-summary.ts");
		expect(summary).not.toContain("--enforce");
	});
});

describe("v6 OPS-2: issue and PR templates", () => {
	test("issue forms parse, blank issues are off and security goes to SECURITY.md", async () => {
		const dir = join(GITHUB, "ISSUE_TEMPLATE");
		const config = YAML.parse(
			await readFile(join(dir, "config.yml"), "utf8")
		) as {
			blank_issues_enabled: boolean;
			contact_links: { url: string }[];
		};
		expect(config.blank_issues_enabled).toBe(false);
		expect(config.contact_links.map((link) => link.url)).toContainEqual(
			expect.stringMatching(SECURITY_MD)
		);
		for (const file of ["bug_report.yml", "feature_request.yml"]) {
			const form = YAML.parse(await readFile(join(dir, file), "utf8")) as {
				body: { type: string }[];
				description: string;
				name: string;
			};
			expect(form.name.length).toBeGreaterThan(0);
			expect(form.description.length).toBeGreaterThan(0);
			expect(form.body.length).toBeGreaterThan(1);
		}
		const template = await readFile(
			join(GITHUB, "pull_request_template.md"),
			"utf8"
		);
		expect(template).toContain("## How it was tested");
	});
});
