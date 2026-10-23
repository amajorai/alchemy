import { fileURLToPath } from "node:url";

import { AGENT_BUNDLE_FILE } from "@alchemy/agent/service";
import { Effect } from "effect";

import { buildBunBundle } from "./bun-bundle";
import {
	AGENT_BUNDLE_SOURCES,
	agentBuildId,
	sourceTreeHash,
} from "./bundle-hash";

const ENTRY = fileURLToPath(new URL("./agent-entry.ts", import.meta.url));

/** Expression the agent bundle reads its build id from (baked in at build time). */
export const AGENT_BUILD_ID_DEFINE = "process.env.AGENT_BUILD_ID";

/**
 * Build the agent into a single Bun-target ESM file (`<dir>/agent.js`) at
 * plan time (see {@link buildBunBundle}). `process.env.AGENT_BUILD_ID` is a
 * compile-time constant inside the bundle ({@link agentBuildId}), and the
 * bundle is cached by the hash of its sources under `ALCHEMY_BUNDLE_CACHE`
 * when that is set (v3 F4).
 */
export const buildAgentBundle: Effect.Effect<string> = Effect.promise(() => {
	const buildId = agentBuildId();
	return buildBunBundle({
		define: { [AGENT_BUILD_ID_DEFINE]: JSON.stringify(buildId) },
		entry: ENTRY,
		fileName: AGENT_BUNDLE_FILE,
		inputHash: sourceTreeHash(AGENT_BUNDLE_SOURCES, {
			extra: [`build-id ${buildId}`],
		}),
		label: "agent",
		tempPrefix: "alchemy-agent-",
	});
});
