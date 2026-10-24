/**
 * Copy the local Alchemy state (`.alchemy/state`) into Postgres (v3 H13).
 *
 *   ALCHEMY_STATE_URL=postgres://… bun scripts/migrate-state.ts --dir /mnt/platform/shared --dry-run
 *
 * The implementation lives in packages/infra/src/migrate-state.ts (where
 * `alchemy` and `effect` resolve). Stop the provisioner first; afterwards set
 * `ALCHEMY_STATE=postgres` and `ALCHEMY_STATE_URL` for the API.
 */
import { migrateStateCli } from "../packages/infra/src/migrate-state";

try {
	process.exitCode = await migrateStateCli(process.argv.slice(2));
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
