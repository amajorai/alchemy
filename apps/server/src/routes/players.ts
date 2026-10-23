import {
	PLAYER_LIST_FILES,
	PlayerActionError,
	PlayerActionInputSchema,
	type PlayersSnapshot,
	playerActionCommands,
} from "@alchemy/shared/players";
import { Hono } from "hono";

import { agentOutdated, badRequest, tooManyRequests } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { parsePlayerList } from "../lib/player-lists";
import { readJson } from "../lib/validate";
import { serverFor } from "../services/access";
import { logActivity } from "../services/activity";
import { requireUser } from "../services/session";
import { RpcError } from "../tunnel/rpc";
import type { AppDeps, AppEnv } from "../types";

const log = createLogger("routes.players");

function emptySnapshot(): PlayersSnapshot {
	return {
		fetchedAt: Date.now(),
		max: 0,
		online: 0,
		players: [],
		source: "none",
		supported: false,
	};
}

/** F3: online players, player actions (via console), list files. Permission `players`. */
export function createPlayerRoutes(deps: AppDeps) {
	const { bus, hub } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/players", async (c) => {
		const { serverId } = await serverFor(c, "players");
		if (!hub.isConnected(serverId)) {
			return c.json(emptySnapshot());
		}
		if (!hub.hasFeature(serverId, "players")) {
			throw agentOutdated("players");
		}
		try {
			const snapshot = await hub.call(serverId, "players.list", {});
			bus.setPlayers(serverId, snapshot);
			return c.json(snapshot);
		} catch (error) {
			if (error instanceof RpcError && error.code === "agent_offline") {
				return c.json(emptySnapshot());
			}
			throw error;
		}
	});

	app.post("/:id/players/action", async (c) => {
		const { user } = c.var;
		const { server, serverId } = await serverFor(c, "players");
		const input = await readJson(c, PlayerActionInputSchema);
		let commands: string[];
		try {
			commands = playerActionCommands(server.gameId, input);
		} catch (error) {
			if (error instanceof PlayerActionError) {
				throw badRequest(error.message);
			}
			throw error;
		}
		const wait = deps.limits.commands.take(user.id, commands.length);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		for (const command of commands) {
			await hub.call(serverId, "console.command", { command });
		}
		const target = input.name ?? input.steamId ?? String(input.userId ?? "");
		await logActivity({
			message: `Player ${input.action.replace("_", " ")}: ${target}`,
			metadata: {
				commands,
				name: input.name ?? null,
				steamId: input.steamId ?? null,
				userId: input.userId ?? null,
			},
			serverId,
			type: `players.${input.action}`,
			userId: user.id,
		});
		return c.json({ commands, ok: true });
	});

	app.get("/:id/players/lists", async (c) => {
		const { server, serverId } = await serverFor(c, "players");
		const files = PLAYER_LIST_FILES[server.gameId] ?? [];
		const lists = await Promise.all(
			files.map(async (file) => {
				let content = "";
				try {
					({ content } = await hub.call(serverId, "fs.readText", {
						path: file.path,
					}));
				} catch (error) {
					if (!(error instanceof RpcError && error.code === "not_found")) {
						throw error;
					}
				}
				let entries: ReturnType<typeof parsePlayerList> = [];
				try {
					entries = parsePlayerList(server.gameId, file.key, content);
				} catch (error) {
					log.warn("unparseable player list", {
						error: errorMessage(error),
						path: file.path,
						serverId,
					});
				}
				return { ...file, entries };
			})
		);
		return c.json({ lists });
	});

	return app;
}
