import { loadAgentConfigFromEnv, runAgent } from "./main";

/** Local development entry: `bun apps/agent/src/dev.ts` with AGENT_* env vars. */
try {
	await runAgent(loadAgentConfigFromEnv());
} catch (error) {
	process.stderr.write(
		`${error instanceof Error ? error.message : String(error)}\n`
	);
	process.exit(1);
}
