import type { GameServerDoc } from "@alchemy/db/models/game-server.model";

import type { AppDeps } from "../types";
import { createLogger, errorMessage } from "./logger";
import { buildRuntimeConfig } from "./runtime-config";

const log = createLogger("apply-config");

/**
 * Push the stored config to a connected agent (`config.apply`). `restart`
 * defaults to restarting a running game. Failures are reported to open
 * panels; the change applies on the next start. Returns whether it applied.
 */
export async function applyRuntimeConfig(
	deps: Pick<AppDeps, "bus" | "config" | "hub">,
	server: GameServerDoc,
	options: { restart?: boolean } = {}
): Promise<boolean> {
	const serverId = server._id.toString();
	if (!deps.hub.isConnected(serverId)) {
		return false;
	}
	try {
		await deps.hub.call(serverId, "config.apply", {
			config: buildRuntimeConfig(server, {
				features: deps.hub.featuresOf(serverId),
				secret: deps.config.betterAuthSecret,
			}),
			restart:
				options.restart ??
				(server.powerState === "running" || server.powerState === "starting"),
		});
		return true;
	} catch (error) {
		log.warn("config.apply failed", { error: errorMessage(error), serverId });
		deps.bus.publish(serverId, {
			message: `Saved, but the running server could not be updated: ${errorMessage(error)}. Changes apply on next start.`,
			type: "error",
		});
		return false;
	}
}
