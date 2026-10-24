import { createHmac } from "node:crypto";

import type { GameServerFields } from "@alchemy/db/models/game-server.model";
import {
	GAMES,
	type GameDefinition,
	gameContainerLimits,
	hasPublicRcon,
	isWeakSecret,
	resolveGameEnv,
} from "@alchemy/shared/games";
import { gameMemoryMb, PLANS } from "@alchemy/shared/plans";
import type { GameRuntimeConfig } from "@alchemy/shared/protocol";
import { SFTP_PORT } from "@alchemy/shared/sftp";

/** `startedPattern` printed by apps/agent/src/dev/fake-game.ts. */
const FAKE_GAME_STARTED_PATTERN = String.raw`Done \([\d.]+s\)! For help, type "help"`;

type ServerLike = Pick<
	GameServerFields,
	"desiredState" | "gameId" | "localPort" | "planId" | "variables"
> &
	Partial<Pick<GameServerFields, "extraPorts" | "sftpEnabled" | "trial">> & {
		/** Needed for the generated-secret fallback (v3 H1). */
		_id?: { toString: () => string };
	};

export interface RuntimeConfigOptions {
	/**
	 * v4: features of the agent the config is for. SFTP settings are only
	 * sent to agents with "sftp" (absent = disabled for older agents).
	 */
	features?: readonly string[];
	/**
	 * Platform secret (BETTER_AUTH_SECRET). A `generate` variable that still
	 * resolves empty gets `HMAC(secret, "<serverId>|<key>")` (v3 H1).
	 */
	secret?: string | null;
}

/** Whether a server's agent should run the SFTP listener (v4 F9). */
export function sftpActive(
	server: Partial<Pick<GameServerFields, "sftpEnabled" | "trial">>,
	features: readonly string[] | undefined
): boolean {
	return (
		Boolean(server.sftpEnabled) &&
		!server.trial?.active &&
		(features ?? []).includes("sftp")
	);
}

/** Thrown when a public-RCON game would start with a guessable password (v3 H1). */
export class WeakSecretError extends Error {
	readonly key: string;
	constructor(gameId: string, key: string) {
		super(
			`Refusing to start ${gameId} with a weak ${key}: set a strong password in the server's settings`
		);
		this.name = "WeakSecretError";
		this.key = key;
	}
}

/** Deterministic per-server fallback for a generated secret (32 base64url chars). */
export function generatedSecretFallback(
	secret: string,
	serverId: string,
	key: string
): string {
	return createHmac("sha256", secret)
		.update(`generated-secret:v1|${serverId}|${key}`)
		.digest("base64url")
		.slice(0, 32);
}

/**
 * v3 H1: fill empty `generate` variables from the HMAC fallback, then
 * refuse weak values while the game's RCON port is public.
 */
function secureGeneratedSecrets(
	game: GameDefinition,
	env: Record<string, string>,
	server: ServerLike,
	options: RuntimeConfigOptions
): void {
	const serverId = server._id?.toString();
	for (const variable of game.variables) {
		if (!variable.generate) {
			continue;
		}
		const value = env[variable.key];
		if ((value ?? "") === "" && options.secret && serverId) {
			env[variable.key] = generatedSecretFallback(
				options.secret,
				serverId,
				variable.key
			);
		}
		// The local driver runs a simulated game without RCON.
		if (
			!server.localPort &&
			hasPublicRcon(game) &&
			isWeakSecret(env[variable.key])
		) {
			throw new WeakSecretError(game.id, variable.key);
		}
	}
}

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
export function buildRuntimeConfig(
	server: ServerLike,
	options: RuntimeConfigOptions = {}
): GameRuntimeConfig {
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
	secureGeneratedSecrets(game, env, server, options);
	const base: GameRuntimeConfig = {
		autoStart: server.desiredState !== "hibernated",
		container: gameContainerLimits(game),
		cpuLimit: plan.vcpu,
		dataMountPath: game.dataMountPath,
		env,
		fileOwner: game.fileOwner,
		gameId: game.id,
		image: game.image,
		memoryLimitMb: memoryMb,
		ports: [
			...game.ports.map((p) => ({
				port: p.port,
				protocol: p.protocol,
				public: p.public,
			})),
			// v4 F13: every agent publishes these (older ones ignore `name`).
			...(server.extraPorts ?? []).map((p) => ({
				name: p.label,
				port: p.port,
				protocol: p.protocol,
				public: true,
			})),
		],
		query: game.query,
		...(sftpActive(server, options.features)
			? { sftp: { enabled: true, port: SFTP_PORT } }
			: {}),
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
		ports: [{ port: server.localPort, protocol: "tcp", public: true }],
		query: "minecraft",
		queryPort: server.localPort,
		startedPattern: FAKE_GAME_STARTED_PATTERN,
		stopCommand: "stop",
	};
}
