/**
 * `bun run setup` (M17): prepare a fresh clone for the dev stack.
 *
 * 1. Check that the running Bun is the root `packageManager` version.
 * 2. Copy `.env.example` to `.env` in apps/server, apps/web and apps/native
 *    where `.env` is missing (an existing `.env` is never replaced).
 * 3. Fill `BETTER_AUTH_SECRET` and `WAKER_TOKEN` in apps/server/.env with
 *    fresh random values, only where they are unset or still the example's
 *    `change-me…` placeholder.
 * 4. Download the mongod binary the dev stack and the tests use.
 * 5. Run `bun run env:generate` (varlock type generation).
 *
 *   bun run setup             # from the repository root
 *   bun run setup --dry-run   # report what would change, write nothing
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { version as bunVersion } from "bun";

import { REPO_ROOT } from "../stack/config";
import { envFileKeys } from "../stack/env";
import { DEV_APPS } from "./config";
import { bunVersionProblem, mergeEnvText } from "./env-file";

/** Secrets `setup` generates, per app. */
export const GENERATED_SECRETS: Readonly<Record<string, readonly string[]>> = {
	"apps/server": ["BETTER_AUTH_SECRET", "WAKER_TOKEN"],
};

export function randomSecret(): string {
	return randomBytes(32).toString("hex");
}

export interface EnvFileReport {
	app: string;
	/** `.env` was created from `.env.example`. */
	copied: boolean;
	filled: string[];
	kept: string[];
	/** Why nothing was done (no `.env.example`, no `.env`). */
	skipped: string | null;
}

function readIfExists(path: string): string | null {
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * Steps 2 and 3 for every app under `repoRoot`. Pure apart from file I/O
 * (none with `dryRun`); `secret` is injectable for tests.
 */
export function setupEnvFiles(
	repoRoot: string,
	options: { dryRun?: boolean; secret?: () => string } = {}
): EnvFileReport[] {
	const secret = options.secret ?? randomSecret;
	return DEV_APPS.map((app) => {
		const dir = join(repoRoot, app);
		const envPath = join(dir, ".env");
		const existing = readIfExists(envPath);
		const example = readIfExists(join(dir, ".env.example"));
		const report: EnvFileReport = {
			app,
			copied: false,
			filled: [],
			kept: [],
			skipped: null,
		};
		let text = existing;
		if (text === null) {
			if (example === null) {
				report.skipped = "no .env and no .env.example";
				return report;
			}
			text = example;
			report.copied = true;
		}
		const secrets = GENERATED_SECRETS[app] ?? [];
		const schemaKeys = envFileKeys(
			readIfExists(join(dir, ".env.schema")) ?? ""
		);
		const merged = mergeEnvText(
			text,
			Object.fromEntries(secrets.map((key) => [key, secret()])),
			schemaKeys
		);
		report.filled = merged.filled;
		report.kept = merged.kept;
		const changed = report.copied || merged.filled.length > 0;
		if (changed && !options.dryRun) {
			writeFileSync(envPath, merged.text, { mode: 0o600 });
		}
		return report;
	});
}

function describe(report: EnvFileReport, dryRun: boolean): string {
	const verb = dryRun ? "would " : "";
	if (report.skipped) {
		return `${report.app}: skipped (${report.skipped})`;
	}
	const parts: string[] = [];
	if (report.copied) {
		parts.push(`${verb}create .env from .env.example`);
	}
	if (report.filled.length > 0) {
		parts.push(`${verb}generate ${report.filled.join(", ")}`);
	}
	if (report.kept.length > 0) {
		parts.push(`kept your ${report.kept.join(", ")}`);
	}
	return `${report.app}: ${parts.length > 0 ? parts.join("; ") : ".env is up to date"}`;
}

async function main(): Promise<number> {
	const dryRun = process.argv.includes("--dry-run");
	const say = (message: string) => process.stdout.write(`[setup] ${message}\n`);

	const rootPackage = JSON.parse(
		readFileSync(join(REPO_ROOT, "package.json"), "utf8")
	) as { packageManager?: string };
	const problem = bunVersionProblem(bunVersion, rootPackage.packageManager);
	if (problem) {
		process.stderr.write(`[setup] ${problem}\n`);
		return 1;
	}
	say(`Bun ${bunVersion} matches packageManager`);

	for (const report of setupEnvFiles(REPO_ROOT, { dryRun })) {
		say(describe(report, dryRun));
	}

	if (dryRun) {
		say("dry run: skipped the mongod download and env:generate");
		return 0;
	}

	if (process.env.DEV_MONGO_URL?.trim()) {
		say(
			"DEV_MONGO_URL is set: the dev stack will use it (mongod download skipped)"
		);
	} else {
		const { MongoBinary } = await import("mongodb-memory-server");
		say(`mongod binary: ${await MongoBinary.getPath()}`);
	}

	const generate = spawnSync("bun", ["run", "env:generate"], {
		cwd: REPO_ROOT,
		stdio: "inherit",
	});
	if (generate.status !== 0) {
		process.stderr.write("[setup] bun run env:generate failed\n");
		return generate.status ?? 1;
	}
	say("done. Next: bun run dev:stack (then bun run seed in another terminal)");
	return 0;
}

if (import.meta.main) {
	process.exitCode = await main();
}
