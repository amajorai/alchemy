import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnSync } from "bun";

const SCRIPT = join(import.meta.dir, "ops-alert-issue.sh");
const TITLE = "ops-alert: hetzner-preflight failing";

interface GhCall {
	readonly args: string[];
	readonly body: string | null;
}

/**
 * Runs scripts/ops-alert-issue.sh with a fake `gh` that answers
 * `issue list` with `openIssues` (number + title) and records every call
 * (and the --body-file contents) as JSON lines.
 */
const run = (options: {
	readonly code: string;
	readonly log?: string;
	readonly openIssues?: readonly { number: number; title: string }[];
}) => {
	const dir = mkdtempSync(join(tmpdir(), "ops-alert-"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const calls = join(dir, "calls.jsonl");
	const listing = (options.openIssues ?? [])
		.map((issue) => `${issue.number}\t${issue.title}`)
		.join("\n");
	writeFileSync(join(dir, "listing.tsv"), listing ? `${listing}\n` : "");
	writeFileSync(
		join(bin, "gh"),
		`#!/usr/bin/env bun
const args = process.argv.slice(2);
const at = args.indexOf("--body-file");
const body = at >= 0 ? require("node:fs").readFileSync(args[at + 1], "utf8") : null;
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, body }) + "\\n");
if (args[0] === "issue" && args[1] === "list") {
  process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(join(dir, "listing.tsv"))}, "utf8"));
}
`,
		{ mode: 0o755 }
	);
	const logFile = join(dir, "check.log");
	writeFileSync(logFile, options.log ?? "");
	const result = spawnSync(
		["bash", SCRIPT, "hetzner-preflight", options.code, logFile],
		{
			env: {
				GITHUB_REPOSITORY: "example/alchemy",
				GITHUB_RUN_ID: "42",
				GITHUB_SERVER_URL: "https://github.com",
				PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			},
			stderr: "pipe",
			stdout: "pipe",
		}
	);
	let recorded: GhCall[] = [];
	try {
		recorded = readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as GhCall);
	} catch {
		recorded = [];
	}
	return {
		calls: recorded,
		exitCode: result.exitCode,
		stdout: result.stdout.toString(),
	};
};

const commands = (calls: readonly GhCall[]) =>
	calls.map((call) => call.args.slice(0, 2).join(" "));

describe("ops-alert-issue.sh (scheduled checks)", () => {
	test("a failure opens a labelled issue with the run link and the output", () => {
		const result = run({
			code: "1",
			log: "\u001b[31mspark: sold out in fsn1, nbg1, hel1\u001b[0m\n```\n",
		});
		expect(result.exitCode).toBe(0);
		expect(commands(result.calls)).toEqual([
			"issue list",
			"label create",
			"issue create",
		]);
		const [, , create] = result.calls;
		expect(create?.args).toContain(TITLE);
		expect(create?.args).toContain("ops-alert");
		expect(create?.body).toContain(
			"https://github.com/example/alchemy/actions/runs/42"
		);
		expect(create?.body).toContain("exit code `1`");
		// ANSI colours stripped; a fence in the output cannot close the block.
		expect(create?.body).toContain("spark: sold out in fsn1, nbg1, hel1");
		expect(create?.body).not.toContain("\u001b[");
		expect(create?.body?.match(/^```$/gm)).toHaveLength(2);
	});

	test("a repeated failure comments on the open issue instead of opening another", () => {
		const result = run({
			code: "2",
			openIssues: [
				{ number: 7, title: "ops-alert: check-unit-economics failing" },
				{ number: 9, title: TITLE },
			],
		});
		expect(result.exitCode).toBe(0);
		expect(commands(result.calls)).toEqual(["issue list", "issue comment"]);
		expect(result.calls[1]?.args.slice(0, 3)).toEqual([
			"issue",
			"comment",
			"9",
		]);
		expect(result.calls[1]?.body).toContain("exit code `2`");
	});

	test("a green run closes the open issue, or does nothing", () => {
		const closed = run({
			code: "0",
			openIssues: [{ number: 9, title: TITLE }],
		});
		expect(closed.exitCode).toBe(0);
		expect(commands(closed.calls)).toEqual(["issue list", "issue close"]);
		expect(closed.calls[1]?.args).toContain("9");
		expect(closed.calls[1]?.args).toContain("completed");
		const quiet = run({
			code: "0",
			openIssues: [
				{ number: 7, title: "ops-alert: check-unit-economics failing" },
			],
		});
		expect(commands(quiet.calls)).toEqual(["issue list"]);
		expect(quiet.stdout).toContain("no open ops-alert issue");
	});

	test("a setup failure before the check ran still opens the issue", () => {
		const result = run({ code: "setup-failed" });
		expect(commands(result.calls)).toEqual([
			"issue list",
			"label create",
			"issue create",
		]);
		expect(result.calls[2]?.body).toContain("exit code `setup-failed`");
		expect(result.calls[2]?.body).not.toContain("<details>");
	});
});
