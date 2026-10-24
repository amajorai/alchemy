/**
 * Copy Alchemy state from the local JSON store (`<dir>/.alchemy/state`) into
 * the Postgres store (v3 H13). Run by `scripts/migrate-state.ts`.
 *
 * Copy, never mirror: records already in Postgres are left alone when they
 * are identical, reported as conflicts when they differ (unless
 * `overwrite`), and nothing is ever deleted from either store. Stack
 * outputs are copied too (Alchemy's `syncState` skips them).
 *
 * Stop the provisioner (and every other deploy) while migrating, then set
 * `ALCHEMY_STATE=postgres` + `ALCHEMY_STATE_URL` before it starts again.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { layer as bunServicesLayer } from "@effect/platform-bun/BunServices";
import { AlchemyContext } from "alchemy";
import type { PersistedState, StateService } from "alchemy/State";
import { makeLocalState } from "alchemy/State";
import { makePostgresState } from "alchemy/State/PostgresState";
import { Effect, Redacted } from "effect";

import { STATE_LOCK_KEY_PREFIX } from "./state";

export interface MigrationOptions {
	/** Only report what would change. */
	readonly dryRun?: boolean;
	/** Replace records that differ in the destination (default: report them as conflicts). */
	readonly overwrite?: boolean;
	/** Only these stacks (default: every stack in the source). */
	readonly stacks?: readonly string[];
}

export type MigrationAction =
	| "copied"
	| "identical"
	| "conflict"
	| "overwritten";

export interface MigrationEntry {
	readonly action: MigrationAction;
	/** Resource FQN, or `null` for the stack output. */
	readonly fqn: string | null;
	readonly stack: string;
	readonly stage: string;
}

export interface MigrationReport {
	readonly conflicts: number;
	readonly copied: number;
	readonly dryRun: boolean;
	readonly entries: MigrationEntry[];
	readonly identical: number;
	readonly overwritten: number;
}

/** Canonical JSON (sorted keys) so key order never counts as a difference. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, inner: unknown) => {
		if (inner && typeof inner === "object" && !Array.isArray(inner)) {
			return Object.fromEntries(
				Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
					a.localeCompare(b)
				)
			);
		}
		return inner;
	});

const decide = (
	source: unknown,
	destination: unknown,
	overwrite: boolean
): MigrationAction => {
	if (destination === undefined || destination === null) {
		return "copied";
	}
	if (canonical(source) === canonical(destination)) {
		return "identical";
	}
	return overwrite ? "overwritten" : "conflict";
};

const writes = (action: MigrationAction, dryRun: boolean): boolean =>
	!dryRun && (action === "copied" || action === "overwritten");

interface CopyContext {
	readonly destination: StateService;
	readonly dryRun: boolean;
	readonly overwrite: boolean;
	readonly source: StateService;
}

/** Copy one stage's records and its stack output. */
const copyStage = Effect.fn("copyStage")(function* (
	context: CopyContext,
	stack: string,
	stage: string
) {
	const { destination, dryRun, overwrite, source } = context;
	const entries: MigrationEntry[] = [];
	const fqns = [...(yield* source.list({ stack, stage }))].sort();
	for (const fqn of fqns) {
		const value: PersistedState | undefined = yield* source.get({
			fqn,
			stack,
			stage,
		});
		if (value === undefined) {
			continue;
		}
		const existing = yield* destination.get({ fqn, stack, stage });
		const action = decide(value, existing, overwrite);
		if (writes(action, dryRun)) {
			yield* destination.set({ fqn, stack, stage, value });
		}
		entries.push({ action, fqn, stack, stage });
	}
	const output = yield* source.getOutput({ stack, stage });
	if (output !== undefined) {
		const existing = yield* destination.getOutput({ stack, stage });
		const action = decide(output, existing, overwrite);
		if (writes(action, dryRun)) {
			yield* destination.setOutput({ stack, stage, value: output });
		}
		entries.push({ action, fqn: null, stack, stage });
	}
	return entries;
});

/** Copy every record (and stack output) of `source` into `destination`. */
export const copyState = Effect.fn("copyState")(function* (
	source: StateService,
	destination: StateService,
	options: MigrationOptions = {}
) {
	const context: CopyContext = {
		destination,
		dryRun: options.dryRun ?? false,
		overwrite: options.overwrite ?? false,
		source,
	};
	const entries: MigrationEntry[] = [];
	const stacks = (yield* source.listStacks()).filter(
		(stack) => options.stacks?.includes(stack) ?? true
	);
	for (const stack of [...stacks].sort()) {
		for (const stage of [...(yield* source.listStages(stack))].sort()) {
			entries.push(...(yield* copyStage(context, stack, stage)));
		}
	}
	const count = (action: MigrationAction) =>
		entries.filter((entry) => entry.action === action).length;
	return {
		conflicts: count("conflict"),
		copied: count("copied"),
		dryRun: context.dryRun,
		entries,
		identical: count("identical"),
		overwritten: count("overwritten"),
	} satisfies MigrationReport;
});

/**
 * Migrate `<dotAlchemy>/state` into the Postgres database at `url`, using
 * the same lock prefix as the stacks (`./state.ts`).
 */
export const migrateLocalStateToPostgres = (input: {
	readonly dotAlchemy: string;
	readonly options?: MigrationOptions;
	readonly url: string;
}) =>
	Effect.scoped(
		Effect.gen(function* () {
			const scope = yield* Effect.scope;
			const source = yield* makeLocalState().pipe(
				Effect.provideService(AlchemyContext, {
					adopt: false,
					dev: false,
					dotAlchemy: input.dotAlchemy,
					updateStateStore: false,
				})
			);
			const destination = yield* makePostgresState(
				{
					lockKeyPrefix: STATE_LOCK_KEY_PREFIX,
					url: Redacted.make(input.url),
				},
				scope
			);
			return yield* copyState(source, destination, input.options);
		})
	);

export interface MigrateStateArgs {
	readonly dir: string;
	readonly dryRun: boolean;
	readonly overwrite: boolean;
	readonly stacks: string[];
}

export const MIGRATE_STATE_USAGE = `Usage: ALCHEMY_STATE_URL=postgres://… bun scripts/migrate-state.ts [options]

Copies the local Alchemy state (<dir>/.alchemy/state) into Postgres.

  --dir <path>     directory holding .alchemy (default: current directory)
  --stack <name>   only this stack (repeatable; default: every stack)
  --dry-run        report what would be copied, write nothing
  --overwrite      replace records that differ in Postgres (default: report conflicts)
`;

/** Parse the CLI arguments (exported for tests). Throws on unknown flags. */
export function parseMigrateStateArgs(
	argv: readonly string[],
	cwd: string = process.cwd()
): MigrateStateArgs {
	const rest = [...argv];
	const value = (flag: string): string => {
		const next = rest.shift();
		if (!next || next.startsWith("--")) {
			throw new Error(`${flag} needs a value`);
		}
		return next;
	};
	let dir = cwd;
	let dryRun = false;
	let overwrite = false;
	const stacks: string[] = [];
	while (rest.length > 0) {
		const flag = rest.shift() ?? "";
		if (flag === "--dir") {
			dir = value(flag);
		} else if (flag === "--stack") {
			stacks.push(value(flag));
		} else if (flag === "--dry-run") {
			dryRun = true;
		} else if (flag === "--overwrite") {
			overwrite = true;
		} else {
			throw new Error(`Unknown argument "${flag}"`);
		}
	}
	return { dir: resolve(cwd, dir), dryRun, overwrite, stacks };
}

/** `scripts/migrate-state.ts` entry. Returns the process exit code. */
export async function migrateStateCli(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env
): Promise<number> {
	if (argv.includes("--help") || argv.includes("-h")) {
		console.log(MIGRATE_STATE_USAGE);
		return 0;
	}
	const args = parseMigrateStateArgs(argv);
	const url = env.ALCHEMY_STATE_URL?.trim();
	if (!url) {
		console.error(`ALCHEMY_STATE_URL is required\n\n${MIGRATE_STATE_USAGE}`);
		return 2;
	}
	const dotAlchemy = resolve(args.dir, ".alchemy");
	if (!existsSync(join(dotAlchemy, "state"))) {
		console.error(`No local state at ${join(dotAlchemy, "state")}`);
		return 2;
	}
	const report = await Effect.runPromise(
		migrateLocalStateToPostgres({
			dotAlchemy,
			options: {
				dryRun: args.dryRun,
				overwrite: args.overwrite,
				stacks: args.stacks.length > 0 ? args.stacks : undefined,
			},
			url,
		}).pipe(Effect.provide(bunServicesLayer))
	);
	for (const entry of report.entries) {
		if (entry.action !== "identical") {
			console.log(
				`${entry.action.padEnd(11)} ${entry.stack}/${entry.stage} ${entry.fqn ?? "(stack output)"}`
			);
		}
	}
	console.log(
		`${report.dryRun ? "[dry run] " : ""}copied ${report.copied}, identical ${report.identical}, overwritten ${report.overwritten}, conflicts ${report.conflicts}`
	);
	if (report.conflicts > 0) {
		console.error(
			"Conflicting records were left untouched; inspect them, then re-run with --overwrite to replace them."
		);
		return 1;
	}
	return 0;
}
