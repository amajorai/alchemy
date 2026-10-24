/**
 * Re-apply the shared game Firewalls (v5 B4, CustomerBase stack) to every
 * game server that lost its own. The CustomerBase deploy declares each
 * Firewall's attachments from a plan-time read, and alchemy detaches every
 * server that is not in that list, so a server created or woken between
 * the plan and the reconcile is left without its game's Firewall. The
 * platform workflow runs this right after every CustomerBase deploy.
 *
 *   HCLOUD_TOKEN=<customer project token> bun scripts/heal-game-firewalls.ts
 *
 * Idempotent (a server that has its Firewall is skipped). Exits 1 when an
 * apply failed (e.g. the server was deleted meanwhile; re-run to check),
 * 2 on a usage or API error.
 */

import { healGameFirewalls } from "../packages/infra/src/game-firewalls";
import type { FetchLike } from "../packages/infra/src/hetzner-api";

export interface HealRun {
	readonly exitCode: number;
	readonly output: string;
}

export async function runHeal(options: {
	readonly env: NodeJS.ProcessEnv;
	readonly fetch?: FetchLike;
}): Promise<HealRun> {
	const token = options.env.HCLOUD_TOKEN?.trim();
	if (!token) {
		throw new Error(
			"HCLOUD_TOKEN (customer project, read & write) is required"
		);
	}
	const result = await healGameFirewalls({ fetch: options.fetch, token });
	const lines = [
		result.applied.length > 0
			? `Re-applied a shared game Firewall to: ${result.applied.join(", ")}`
			: "Every game server has its shared game Firewall.",
		...result.failed.map((failure) => `FAILED ${failure}`),
	];
	return {
		exitCode: result.failed.length > 0 ? 1 : 0,
		output: lines.join("\n"),
	};
}

if (import.meta.main) {
	try {
		const result = await runHeal({ env: process.env });
		console.log(result.output);
		process.exit(result.exitCode);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
}
