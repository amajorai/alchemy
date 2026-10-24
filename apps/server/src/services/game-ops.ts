import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import { mergeVariables } from "@alchemy/db/variables";
import type { Backup } from "@alchemy/shared/protocol";

import { ApiHttpError } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { stopGameGracefully } from "../provisioner/worker";
import { rpcTimeoutFor } from "../tunnel/rpc";
import type { AppDeps } from "../types";

const log = createLogger("game-ops");

/** A safety backup must be ready within this long. */
const SAFETY_BACKUP_TIMEOUT_MS = 30 * 60_000;
const BACKUP_POLL_MS = 15_000;
const RUNNING_STATES = new Set(["running", "starting"]);

type Deps = Pick<AppDeps, "bus" | "hub" | "offsite">;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Take a local backup and wait until it is ready (v4: before modpack,
 * version and world changes). Throws 502 `backup_failed` when it fails.
 */
export async function createSafetyBackup(
	deps: Deps,
	serverId: string,
	name: string,
	userId: string | null,
	timeoutMs = SAFETY_BACKUP_TIMEOUT_MS
): Promise<Backup> {
	const seen = new Map<string, Backup>();
	const unsubscribe = deps.bus.subscribe(serverId, (message) => {
		if (message.type === "backup") {
			seen.set(message.backup.id, message.backup);
		}
	});
	try {
		const created = await deps.hub.call(
			serverId,
			"backup.create",
			{ name: name.slice(0, 100) },
			{ timeoutMs: rpcTimeoutFor("backup.create") }
		);
		await deps.offsite.recordCreated(serverId, created, userId, false);
		let current: Backup = created;
		const deadline = Date.now() + timeoutMs;
		let lastPoll = Date.now();
		while (current.status === "creating") {
			if (Date.now() > deadline) {
				throw new ApiHttpError(
					504,
					"backup_failed",
					"The safety backup timed out"
				);
			}
			await sleep(250);
			const event = seen.get(created.id);
			if (event) {
				current = event;
				continue;
			}
			if (Date.now() - lastPoll >= BACKUP_POLL_MS) {
				lastPoll = Date.now();
				const { backups } = await deps.hub.call(serverId, "backup.list", {});
				current = backups.find((b) => b.id === created.id) ?? current;
			}
		}
		if (current.status !== "ready") {
			throw new ApiHttpError(
				502,
				"backup_failed",
				`The safety backup failed${current.error ? `: ${current.error}` : ""}; nothing was changed`
			);
		}
		return current;
	} finally {
		unsubscribe();
	}
}

/** Stop the game if it runs; returns whether it was running (to start it again). */
export async function stopIfRunning(
	deps: Pick<AppDeps, "hub">,
	server: GameServerDoc
): Promise<boolean> {
	const serverId = server._id.toString();
	const status = await deps.hub.call(
		serverId,
		"status.get",
		{},
		{ timeoutMs: 10_000 }
	);
	if (!RUNNING_STATES.has(status.state)) {
		return false;
	}
	const stopped = await stopGameGracefully(
		deps.hub,
		serverId,
		AbortSignal.timeout(3 * 60_000)
	);
	if (!stopped) {
		throw new ApiHttpError(
			409,
			"game_must_be_stopped",
			"The game did not stop in time; stop it and try again"
		);
	}
	return true;
}

/** Start the game again after a change (best effort; errors are reported to panels). */
export async function startAgain(
	deps: Pick<AppDeps, "bus" | "hub">,
	serverId: string
): Promise<void> {
	try {
		await deps.hub.call(serverId, "power.start", {});
	} catch (error) {
		log.warn("restart after change failed", {
			error: errorMessage(error),
			serverId,
		});
		deps.bus.publish(serverId, {
			message: `The change was applied, but the game could not be started: ${errorMessage(error)}`,
			type: "error",
		});
	}
}

/** Merge variables into the server (internal writes: no user validation). */
export async function setServerVariables(
	deps: Pick<AppDeps, "store">,
	server: GameServerDoc,
	variables: Record<string, string>
): Promise<GameServerDoc> {
	const merged = mergeVariables(server.gameId, server.variables, variables);
	return (
		(await deps.store.update(server._id.toString(), {
			$set: { variables: merged },
		})) ?? server
	);
}
