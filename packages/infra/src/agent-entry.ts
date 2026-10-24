/**
 * Bun entrypoint of the agent bundle shipped to game VMs (built by
 * ./agent-bundle.ts, executed by the launcher in apps/agent/src/service.ts).
 * Not imported anywhere else.
 */
import { loadAgentConfigFromEnv, runAgent } from "@alchemy/agent/main";

try {
	await runAgent(loadAgentConfigFromEnv(process.env));
} catch (error) {
	console.error("[agent] fatal:", error);
	process.exit(1);
}
