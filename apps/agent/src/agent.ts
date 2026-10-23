import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import type {
	AgentFeature,
	ControlToAgentMessage,
} from "@alchemy/shared/protocol";
import {
	AGENT_CONNECT_PATH,
	AGENT_PROTOCOL_VERSION,
	PLAYERS_POLL_INTERVAL_MS,
} from "@alchemy/shared/protocol";
import { BackupManager } from "./backups";
import { type AgentConfigShape as AgentConfig, tunnelUrl } from "./config";
import { DiskMonitor } from "./disk";
import { FileManager } from "./fs";
import { GameManager } from "./game";
import { createLogger, registerSecret, setLogLevel } from "./log";
import { discoverPublicIps } from "./metadata";
import { parseOwner } from "./owner";
import { isWithin } from "./paths";
import { PlayerTracker } from "./players";
import { dispatchRpc, type RpcHandlers } from "./rpc";
import { DockerDriver } from "./runtime/docker";
import { ProcessDriver } from "./runtime/process";
import type { RuntimeDriver } from "./runtime/types";
import { StatsCollector } from "./stats";
import { Tunnel } from "./tunnel";
import { UploadManager } from "./uploads";
import {
	growVolumeFilesystem,
	hardenVolumeMounts,
	VOLUME_MOUNT_PATH,
	waitForVolume,
} from "./volume";

const log = createLogger("agent");

/**
 * Capabilities this agent build implements, sent in `hello.features`. Only
 * list a feature of `AGENT_FEATURES` once it is implemented: the control
 * plane gates RPCs, config fields and expected events on this list.
 */
export const ADVERTISED_FEATURES: readonly AgentFeature[] = [
	"players",
	"extract-guard",
	"streaming-upload",
	"disk-events",
	"owned-reads",
	"hardened-runtime",
];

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
	readonly players: PlayerTracker;
	/** Stop the game gracefully, close the tunnel and release resources. */
	shutdown: () => Promise<void>;
	readonly tunnel: Tunnel;
}

/**
 * After a plan change grew the Volume (F6), grow its filesystem online.
 * Production (docker) VMs only; never fatal.
 */
async function growDataVolume(config: AgentConfig): Promise<void> {
	if (
		config.runtime !== "docker" ||
		!isWithin(config.dataDir, VOLUME_MOUNT_PATH)
	) {
		return;
	}
	const result = await growVolumeFilesystem();
	if (result.grown) {
		log.info("grew the data volume filesystem", {
			fromBytes: result.fromBytes,
			toBytes: result.toBytes,
		});
	} else {
		log.debug("data volume filesystem not grown", { reason: result.reason });
	}
}

/**
 * v3 H2: remount the Volume nosuid,nodev and bind the backups dir noexec.
 * Production (docker) VMs only; never fatal.
 */
async function hardenDataVolume(config: AgentConfig): Promise<void> {
	if (
		config.runtime !== "docker" ||
		!isWithin(config.dataDir, VOLUME_MOUNT_PATH)
	) {
		return;
	}
	const result = await hardenVolumeMounts({ backupDir: config.backupDir });
	if (result.actions.length > 0) {
		log.info("hardened the data volume mounts", { actions: result.actions });
	}
	if (result.errors.length > 0) {
		log.warn("could not fully harden the data volume mounts", {
			errors: result.errors,
		});
	}
}

function createDriver(config: AgentConfig): RuntimeDriver {
	if (config.runtime === "process") {
		return new ProcessDriver({
			command: config.processCommand ?? "",
			dataDir: config.dataDir,
			stateDir: config.stateDir,
		});
	}
	return new DockerDriver({
		dataDir: config.dataDir,
		requireImageDigest: config.requireImageDigest,
	});
}

/** Wire every subsystem together and connect the tunnel. */
export async function startAgent(config: AgentConfig): Promise<Agent> {
	setLogLevel(config.logLevel);
	registerSecret(config.token);
	await waitForVolume([config.dataDir, config.backupDir]);
	await growDataVolume(config).catch((error) =>
		log.warn("volume filesystem grow failed", error)
	);
	await mkdir(config.dataDir, { recursive: true });
	await mkdir(config.backupDir, { recursive: true });
	await mkdir(config.stateDir, { mode: 0o700, recursive: true });
	await hardenDataVolume(config).catch((error) =>
		log.warn("volume mount hardening failed", error)
	);

	// Late-bound so subsystems can emit before the tunnel exists.
	let tunnel: Tunnel | null = null;
	const emit: ConstructorParameters<typeof GameManager>[0]["emit"] = (
		event
	) => {
		tunnel?.sendEvent(event);
	};

	const driver = createDriver(config);
	const game = new GameManager({
		dataDir: config.dataDir,
		driver,
		emit,
		stateDir: config.stateDir,
	});
	const players = new PlayerTracker({
		config: () => game.config,
		emit: (snapshot) => emit({ event: "players", players: snapshot }),
		game,
		runtime: driver,
	});
	const disk = new DiskMonitor({ dir: config.dataDir, emit });
	const owner = () => parseOwner(game.config?.fileOwner);
	const files = new FileManager(config.dataDir, owner, { disk });
	const uploads = new UploadManager(files);
	const backups = new BackupManager({
		backupDir: config.backupDir,
		dataDir: config.dataDir,
		disk,
		emit,
		game,
		owner,
		reserveVolumeShare: isWithin(config.backupDir, VOLUME_MOUNT_PATH),
	});
	const stats = new StatsCollector({
		disk,
		emit,
		game,
		intervalMs: config.statsIntervalMs,
		// Games without a query protocol (Bedrock) count players from the
		// tracker's console polls, so idle hibernation works for them too.
		playerCounts: () => {
			const { latest } = players;
			const fresh =
				latest?.supported === true &&
				Date.now() - latest.fetchedAt < 2 * PLAYERS_POLL_INTERVAL_MS;
			return fresh ? { max: latest.max, online: latest.online } : null;
		},
	});

	const ok = { ok: true } as const;
	const handlers: RpcHandlers = {
		"backup.create": (p) => backups.create(p.name, p.scheduleId),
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
		"fs.uploadBegin": (p) => uploads.begin(p.path, p.size, p.streaming),
		"fs.uploadChunk": (p) => uploads.chunk(p.uploadId, p.offset, p.data),
		"fs.uploadEnd": (p) => uploads.end(p.uploadId, p.size),
		"fs.writeText": (p) => files.writeText(p.path, p.content),
		"game.reinstall": (p) =>
			withGrace(game.reinstall(p.wipeData), "game.reinstall"),
		"players.list": () => players.list(),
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
				disk.announce();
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
				features: [...ADVERTISED_FEATURES],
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
	players.start();
	uploads.startTempSweeper();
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
		players,
		shutdown: () => {
			shutdownPromise ??= (async () => {
				log.info("shutting down");
				stats.stop();
				players.stop();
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
