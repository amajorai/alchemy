/**
 * Bun entrypoint of the waker bundle shipped to waker VMs (built by
 * ./waker-bundle.ts, executed by the launcher in apps/waker/src/service.ts).
 * Not imported anywhere else.
 */
import { loadWakerConfigFromEnv, runWaker } from "@alchemy/waker/main";

try {
	await runWaker(loadWakerConfigFromEnv(process.env));
} catch (error) {
	console.error("[waker] fatal:", error);
	process.exit(1);
}
