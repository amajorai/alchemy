import { fileURLToPath } from "node:url";

import { AGENT_BUNDLE_FILE } from "@alchemy/agent/service";
import { Effect } from "effect";

import { buildBunBundle } from "./bun-bundle";

const ENTRY = fileURLToPath(new URL("./agent-entry.ts", import.meta.url));

/**
 * Build the agent into a single Bun-target ESM file (`<dir>/agent.js`) at
 * plan time (see {@link buildBunBundle}).
 */
export const buildAgentBundle: Effect.Effect<string> = Effect.promise(() =>
	buildBunBundle({
		entry: ENTRY,
		fileName: AGENT_BUNDLE_FILE,
		label: "agent",
		tempPrefix: "alchemy-agent-",
	})
);
