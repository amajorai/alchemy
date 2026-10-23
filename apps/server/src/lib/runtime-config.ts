import type { GameServerFields } from "@alchemy/db/models/game-server.model";
import { GAMES, resolveGameEnv } from "@alchemy/shared/games";
import { gameMemoryMb, PLANS } from "@alchemy/shared/plans";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";

/** `startedPattern` printed by apps/agent/src/dev/fake-game.ts. */
const FAKE_GAME_STARTED_PATTERN = String.raw`Done \([\d.]+s\)! For help, type "help"`;

type ServerLike = Pick<
	GameServerFields,
	"desiredState" | "gameId" | "localPort" | "planId" | "variables"
>;

function variablesRecord(
	vars: ServerLike["variables"]
): Record<string, string> {
	if (!vars) {
		return {};
	}
	return vars instanceof Map
		? Object.fromEntries(vars.entries())
		: { ...(vars as Record<string, string>) };
}

/**
 * Authoritative runtime config sent to the agent in `welcome` / `config.apply`.
 * For the local driver (`localPort` set) the game is the simulated
 * Minecraft-like process listening on `localPort`.
 */
export function buildRuntimeConfig(server: ServerLike): GameRuntimeConfig {
	const game = GAMES[server.gameId];
	const plan = PLANS[server.planId];
	if (!(game && plan)) {
		throw new Error(
			`Unknown game "${server.gameId}" or plan "${server.planId}"`
		);
	}
	const memoryMb = gameMemoryMb(plan);
	const env = resolveGameEnv(game, variablesRecord(server.variables), {
		memoryMb,
	});
	const base: GameRuntimeConfig = {
		autoStart: server.desiredState !== "hibernated",
		cpuLimit: plan.vcpu,
		dataMountPath: game.dataMountPath,
		env,
		fileOwner: game.fileOwner,
		gameId: game.id,
		image: game.image,
		memoryLimitMb: memoryMb,
		ports: game.ports.map((p) => ({ port: p.port, protocol: p.protocol })),
		query: game.query,
		startedPattern: game.startedPattern,
		stopCommand: game.stopCommand,
	};
	if (!server.localPort) {
		return base;
	}
	const maxPlayers =
		env.MAX_PLAYERS ?? env.SRCDS_MAXPLAYERS ?? env.CS2_MAXPLAYERS ?? "20";
	const motd =
		env.MOTD ?? env.SERVER_NAME ?? env.SRCDS_HOSTNAME ?? env.CS2_SERVERNAME;
	return {
		...base,
		env: {
			...env,
			FAKE_GAME_MAX_PLAYERS: maxPlayers,
			FAKE_GAME_PORT: String(server.localPort),
			...(motd ? { FAKE_GAME_MOTD: motd } : {}),
		},
		ports: [{ port: server.localPort, protocol: "tcp" }],
		query: "minecraft",
		queryPort: server.localPort,
		startedPattern: FAKE_GAME_STARTED_PATTERN,
		stopCommand: "stop",
	};
}
