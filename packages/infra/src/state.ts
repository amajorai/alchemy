import { localState } from "alchemy";
import { postgresState } from "alchemy/State/PostgresState";
import { Redacted } from "effect";

/** Advisory-lock key prefix of the Postgres store (shared with scripts/migrate-state.ts). */
export const STATE_LOCK_KEY_PREFIX = "alchemy-game-cloud";

/**
 * State store shared by both stacks.
 *
 * - default: `Alchemy.localState()` — JSON files under `<cwd>/.alchemy/state`
 *   (the provisioner runs the CLI with cwd = repo root, so per-server state
 *   lives in `<repo>/.alchemy/`).
 * - `ALCHEMY_STATE=postgres` + `ALCHEMY_STATE_URL=postgres://…`: Alchemy's
 *   Postgres store (tables `alchemy_resource_state` / `alchemy_stack_output`,
 *   per stack/stage advisory locks), so the control plane can be stateless.
 *   Requires the optional peer `@effect/sql-pg` to be installed (alchemy
 *   imports it lazily, only when this store is used).
 */
export const stateLayer = (env: NodeJS.ProcessEnv = process.env) => {
	const mode = (env.ALCHEMY_STATE ?? "local").trim().toLowerCase();
	if (mode === "postgres") {
		const url = env.ALCHEMY_STATE_URL;
		if (!url) {
			throw new Error(
				"ALCHEMY_STATE=postgres requires ALCHEMY_STATE_URL (a postgres:// connection URL)"
			);
		}
		return postgresState({
			lockKeyPrefix: STATE_LOCK_KEY_PREFIX,
			url: Redacted.make(url),
		});
	}
	if (mode !== "local") {
		throw new Error(
			`Unsupported ALCHEMY_STATE "${mode}" (expected "local" or "postgres")`
		);
	}
	return localState();
};
