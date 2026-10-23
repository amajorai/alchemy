import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import type { ControlToAgentMessage } from "@alchemy/shared/protocol";
import {
	AGENT_CONNECT_PATH,
	AGENT_PROTOCOL_VERSION,
} from "@alchemy/shared/protocol";
import { BackupManager } from "./backups";
import { type AgentConfigShape as AgentConfig, tunnelUrl } from "./config";
import { FileManager } from "./fs";
import { GameManager } from "./game";
import { createLogger, registerSecret, setLogLevel } from "./log";
import { discoverPublicIps } from "./metadata";
import { parseOwner } from "./owner";
import { dispatchRpc, type RpcHandlers } from "./rpc";
import { DockerDriver } from "./runtime/docker";
import { ProcessDriver } from "./runtime/process";
import type { RuntimeDriver } from "./runtime/types";
import { StatsCollector } from "./stats";
import { Tunnel } from "./tunnel";
import { UploadManager } from "./uploads";
import { waitForVolume } from "./volume";

const log = createLogger("agent");

/**
 * Long-running power operations (docker pull, graceful stop, restore) can take
 * minutes. Wait up to `graceMs`: errors raised in that window (no config,
 * busy, ...) are returned to the caller; after it the RPC answers ok and the
 * operation continues, reporting progress through state/install/backup events.
 */
export const OPERATION_GRACE_MS = 10_000;

async function withGrace<T>(
	operation: Promise<T>,
	label: string,
	graceMs = OPERATION_GRACE_MS
): Promise<{ ok: true }> {
	let finished = false;
	const tracked = operation.then(
		() => {
			finished = true;
		},
		(error: unknown) => {
			finished = true;
			throw error;
		}
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const grace = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, graceMs);
	});
	try {
		await Promise.race([tracked, grace]);
	} finally {
		clearTimeout(timer);
	}
	if (!finished) {
		tracked.catch((error) => log.error(`${label} failed`, error));
	}
	return { ok: true };
}

export interface Agent {
	readonly backups: BackupManager;
	readonly files: FileManager;
	readonly game: GameManager;
	/** Stop the game gracefully, close the tunnel and release resources. */
	shutdown: () => Promise<void>;
	readonly tunnel: Tunnel;
}

function createDriver(config: AgentConfig): RuntimeDriver {
	if (config.runtime === "process") {
		return new ProcessDriver({
			command: config.processCommand ?? "",
			dataDir: config.dataDir,
			stateDir: config.stateDir,
		});
	}
	return new DockerDriver({ dataDir: config.dataDir });
}

/** Wire every subsystem together and connect the tunnel. */
export async function startAgent(config: AgentConfig): Promise<Agent> {
	setLogLevel(config.logLevel);
	registerSecret(config.token);
	await waitForVolume([config.dataDir, config.backupDir]);
	await mkdir(config.dataDir, { recursive: true });
	await mkdir(config.backupDir, { recursive: true });
	await mkdir(config.stateDir, { mode: 0o700, recursive: true });

	// Late-bound so subsystems can emit before the tunnel exists.
	let tunnel: Tunnel | null = null;
	const emit: ConstructorParameters<typeof GameManager>[0]["emit"] = (
		event
	) => {
		tunnel?.sendEvent(event);
	};

	const game = new GameManager({
		dataDir: config.dataDir,
		driver: createDriver(config),
		emit,
		stateDir: config.stateDir,
	});
	const files = new FileManager(config.dataDir, () =>
		parseOwner(game.config?.fileOwner)
	);
	const uploads = new UploadManager(files);
	const backups = new BackupManager({
		backupDir: config.backupDir,
		dataDir: config.dataDir,
		emit,
		game,
	});
	const stats = new StatsCollector({
		dataDir: config.dataDir,
		emit,
		game,
		intervalMs: config.statsIntervalMs,
	});

	const ok = { ok: true } as const;
	const handlers: RpcHandlers = {
		"backup.create": (p) => backups.create(p.name),
		"backup.delete": (p) => backups.delete(p.id),
		"backup.list": () => backups.list(),
		"backup.restore": (p) => withGrace(backups.restore(p.id), "backup.restore"),
		"config.apply": (p) =>
			withGrace(game.applyConfig(p.config, p.restart), "config.apply"),
		"console.command": async (p) => {
			await game.sendCommand(p.command);
			return ok;
		},
		"console.history": async (p) => ({ lines: game.console.history(p.lines) }),
		"fs.chmod": (p) => files.chmod(p.path, p.mode),
		"fs.compress": (p) => files.compress(p.paths, p.destination),
		"fs.copy": (p) => files.copy(p.from, p.to),
		"fs.delete": (p) => files.delete(p.paths),
		"fs.extract": (p) => files.extract(p.path, p.destination),
		"fs.list": (p) => files.list(p.path),
		"fs.mkdir": (p) => files.mkdir(p.path),
		"fs.pull": (p) => files.pull(p.path, p.url),
		"fs.readChunk": (p) => files.readChunk(p.path, p.offset, p.length),
		"fs.readText": (p) => files.readText(p.path),
		"fs.rename": (p) => files.rename(p.from, p.to),
		"fs.stat": (p) => files.stat(p.path),
		"fs.uploadAbort": (p) => uploads.abort(p.uploadId),
		"fs.uploadBegin": (p) => uploads.begin(p.path, p.size),
		"fs.uploadChunk": (p) => uploads.chunk(p.uploadId, p.offset, p.data),
		"fs.uploadEnd": (p) => uploads.end(p.uploadId),
		"fs.writeText": (p) => files.writeText(p.path, p.content),
		"game.reinstall": (p) =>
			withGrace(game.reinstall(p.wipeData), "game.reinstall"),
		"power.kill": async () => {
			await game.kill();
			return ok;
		},
		"power.restart": () => withGrace(game.restart(), "power.restart"),
		"power.start": () => withGrace(game.start(), "power.start"),
		"power.stop": () => withGrace(game.stop(), "power.stop"),
		"status.get": async () => ({
			config: game.config,
			state: game.state,
			stats: stats.latest,
		}),
	};

	const handleMessage = (message: ControlToAgentMessage) => {
		switch (message.type) {
			case "ping":
				tunnel?.send({ ts: message.ts, type: "pong" });
				return;
			case "welcome":
				if (message.protocolVersion !== AGENT_PROTOCOL_VERSION) {
					log.warn("protocol version mismatch", {
						agent: AGENT_PROTOCOL_VERSION,
						control: message.protocolVersion,
					});
				}
				tunnel?.markHealthy();
				tunnel?.sendEvent({ event: "state", state: game.state });
				game
					.onWelcome(message.config)
					.catch((error) => log.error("failed to apply welcome config", error));
				return;
			case "rpc":
				dispatchRpc(handlers, message.method, message.params).then(
					(outcome) => {
						tunnel?.send(
							outcome.ok
								? {
										id: message.id,
										ok: true,
										result: outcome.result,
										type: "rpc_result",
									}
								: {
										error: outcome.error,
										id: message.id,
										ok: false,
										type: "rpc_result",
									}
						);
					},
					(error) => log.error("rpc dispatch crashed", error)
				);
				return;
			default:
				return;
		}
	};

	tunnel = new Tunnel({
		buildHello: async () => {
			const ips = await discoverPublicIps(config.metadataUrl);
			return {
				agentVersion: config.agentVersion,
				hostname: hostname(),
				protocolVersion: AGENT_PROTOCOL_VERSION,
				publicIpv4: ips.ipv4,
				publicIpv6: ips.ipv6,
				serverId: config.serverId,
				state: game.state,
				type: "hello",
			};
		},
		onInvalidRpc: (id, message) => {
			tunnel?.send({
				error: { code: "invalid_params", message },
				id,
				ok: false,
				type: "rpc_result",
			});
		},
		onMessage: handleMessage,
		serverId: config.serverId,
		token: config.token,
		url: tunnelUrl(config.controlPlaneUrl, AGENT_CONNECT_PATH),
	});

	await backups.init();
	// Autostart from the persisted config before the tunnel is even up.
	await game.init();
	tunnel.start();
	stats.start();
	log.info("agent started", {
		dataDir: config.dataDir,
		runtime: config.runtime,
		serverId: config.serverId,
		version: config.agentVersion,
	});

	let shutdownPromise: Promise<void> | null = null;
	const activeTunnel = tunnel;
	return {
		backups,
		files,
		game,
		shutdown: () => {
			shutdownPromise ??= (async () => {
				log.info("shutting down");
				stats.stop();
				try {
					await game.shutdown();
				} catch (error) {
					log.error("failed to stop game cleanly", error);
				}
				await uploads.close().catch(() => undefined);
				game.console.flush();
				// Give the final state/console events a moment to leave the socket.
				await new Promise((resolve) => setTimeout(resolve, 200));
				activeTunnel.stop();
			})();
			return shutdownPromise;
		},
		tunnel: activeTunnel,
	};
}
