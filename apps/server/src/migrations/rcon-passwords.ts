import { GameServer } from "@alchemy/db/models/game-server.model";
import { fillGeneratedSecrets } from "@alchemy/db/variables";
import {
	GAME_LIST,
	type GameDefinition,
	generatedVariableKeys,
} from "@alchemy/shared/games";

import { createLogger, errorMessage } from "../lib/logger";
import { buildRuntimeConfig } from "../lib/runtime-config";
import { logActivity } from "../services/activity";
import type { ServerStore } from "../services/server-store";
import type { TunnelHub } from "../tunnel/hub";

const log = createLogger("migrations.rcon");

/** Games with generated RCON passwords (cs2, tf2). */
function gamesWithGeneratedSecrets(): GameDefinition[] {
	return GAME_LIST.filter((game) => generatedVariableKeys(game).length > 0);
}

export interface RconMigrationDeps {
	hub: Pick<TunnelHub, "call" | "isConnected"> &
		Partial<Pick<TunnelHub, "featuresOf">>;
	/** BETTER_AUTH_SECRET (for the runtime config's generated-secret fallback). */
	secret: string;
	store: Pick<ServerStore, "update">;
}

export interface RconMigrationResult {
	/** Servers whose config was pushed to a connected agent right away. */
	applied: number;
	/** Servers that got a generated password. */
	updated: number;
}

/**
 * v3 H1 one-off migration (idempotent, runs at boot): every live cs2/tf2
 * server whose RCON password is unset or weak ("changeme") gets a generated
 * one. A connected agent gets `config.apply` (restarting a running game);
 * otherwise `configApplyPending` makes the next tunnel `ready` do it.
 */
export async function migrateRconPasswords(
	deps: RconMigrationDeps
): Promise<RconMigrationResult> {
	const result: RconMigrationResult = { applied: 0, updated: 0 };
	for (const game of gamesWithGeneratedSecrets()) {
		const servers = await GameServer.find({
			gameId: game.id,
			status: { $nin: ["deleted", "deleting"] },
		}).exec();
		for (const server of servers) {
			const { generated, variables } = fillGeneratedSecrets(
				game,
				server.variables
			);
			if (generated.length === 0) {
				continue;
			}
			const serverId = server._id.toString();
			const updated = await deps.store.update(serverId, {
				$set: { configApplyPending: true, variables },
			});
			if (!updated) {
				continue;
			}
			result.updated += 1;
			await logActivity({
				message: `Generated a new ${generated.join(", ")} (the image default was public)`,
				metadata: { keys: generated },
				serverId,
				type: "security.rcon_password_generated",
			});
			if (await applyPendingConfig(deps, updated)) {
				result.applied += 1;
			}
		}
	}
	if (result.updated > 0) {
		log.info("generated rcon passwords", { ...result });
	}
	return result;
}

/**
 * Push the stored runtime config to a connected agent when
 * `configApplyPending` is set (restarting a running game), then clear the
 * flag. Returns false when nothing was applied (offline, not pending).
 */
export async function applyPendingConfig(
	deps: RconMigrationDeps,
	server: Parameters<typeof buildRuntimeConfig>[0] & {
		_id: { toString: () => string };
		configApplyPending?: boolean;
		powerState?: string | null;
	}
): Promise<boolean> {
	const serverId = server._id.toString();
	if (!(server.configApplyPending && deps.hub.isConnected(serverId))) {
		return false;
	}
	try {
		await deps.hub.call(serverId, "config.apply", {
			config: buildRuntimeConfig(server, {
				features: deps.hub.featuresOf?.(serverId),
				secret: deps.secret,
			}),
			restart:
				server.powerState === "running" || server.powerState === "starting",
		});
		await deps.store.update(serverId, {
			$set: { configApplyPending: false },
		});
		return true;
	} catch (error) {
		log.warn("pending config.apply failed", {
			error: errorMessage(error),
			serverId,
		});
		return false;
	}
}
