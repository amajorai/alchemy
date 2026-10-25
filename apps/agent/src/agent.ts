import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import type {
	AgentFeature,
	ControlToAgentMessage,
	GameRuntimeConfig,
} from "@alchemy/shared/protocol";
import {
	AGENT_CONNECT_PATH,
	AGENT_PROTOCOL_VERSION,
	DISK_FULL_PERCENT,
	GAME_NETWORK_SUBNET,
	PLAYERS_POLL_INTERVAL_MS,
} from "@alchemy/shared/protocol";
import { BackupManager } from "./backups";
import { type AgentConfigShape as AgentConfig, tunnelUrl } from "./config";
import { findCrashReport } from "./crash-report";
import { DiskMonitor } from "./disk";
import { FileManager } from "./fs";
import { GameManager } from "./game";
import { checkEgress, checkSnat, HealthReporter, readSnatIpv4 } from "./health";
import { createLogger, registerSecret, setLogLevel } from "./log";
import { discoverPublicIps } from "./metadata";
import { parseOwner } from "./owner";
import { isWithin } from "./paths";
import { PlayerTracker } from "./players";
import { dispatchRpc, type RpcHandlers } from "./rpc";
import { DockerDriver } from "./runtime/docker";
import { ProcessDriver } from "./runtime/process";
import type { RuntimeDriver } from "./runtime/types";
import { searchFiles } from "./search";
import { SftpServer } from "./sftp/server";
import { HostShutdown } from "./shutdown";
import { StatsCollector } from "./stats";
import { Tunnel } from "./tunnel";
import { UploadManager } from "./uploads";
import { AGENT_BUILD_ID } from "./version";
import {
	growVolumeFilesystem,
	hardenVolumeMounts,
	VOLUME_MOUNT_PATH,
	waitForVolume,
} from "./volume";
import { WorldManager } from "./worlds";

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
	"offsite-backups",
	"worlds",
	"sftp",
	"agent-health",
	"agent-requests",
	"prepare-shutdown",
	"crash-report",
	"fs-search",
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
	readonly health: HealthReporter;
	readonly players: PlayerTracker;
	readonly sftp: SftpServer;
	/** Stop the game gracefully, close the tunnel and release resources. */
	shutdown: () => Promise<void>;
	readonly tunnel: Tunnel;
	readonly worlds: WorldManager;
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
	const disk = new DiskMonitor({ dir: config.dataDir, emit });
	// Late-bound: the SFTP listener follows `GameRuntimeConfig.sftp` (v4 F9).
	let sftp: SftpServer | null = null;
	// Late-bound (v6 M1): no listener while the host is shutting down.
	let hostShutdown: HostShutdown | null = null;
	const applySftp = (runtime: GameRuntimeConfig["sftp"]) => {
		if (hostShutdown?.active) {
			return Promise.resolve();
		}
		return (sftp?.apply(runtime) ?? Promise.resolve()).catch((error) =>
			log.error("failed to apply the SFTP settings", error)
		);
	};
	const game: GameManager = new GameManager({
		// v7 P1: read as the game's file owner (late-bound: the config owns it).
		crashReport: () =>
			findCrashReport({
				dataDir: config.dataDir,
				owner: parseOwner(game.config?.fileOwner),
			}),
		dataDir: config.dataDir,
		driver,
		emit,
		onConfig: (next) => {
			applySftp(next?.sftp);
		},
		pidFile: config.e2ePidFile,
		stateDir: config.stateDir,
	});
	const players = new PlayerTracker({
		config: () => game.config,
		emit: (snapshot) => emit({ event: "players", players: snapshot }),
		game,
		runtime: driver,
	});
	const owner = () => parseOwner(game.config?.fileOwner);
	const files = new FileManager(config.dataDir, owner, {
		disk,
		// v6 L15: fs.pull never reaches this VM, its Floating IP or the game network.
		pullGuard: {
			blockedCidrs: [GAME_NETWORK_SUBNET],
			selfAddresses: async () => {
				const [ips, floating] = await Promise.all([
					discoverPublicIps(config.metadataUrl),
					readSnatIpv4().catch(() => null),
				]);
				return [ips.ipv4, ips.ipv6, floating];
			},
		},
	});
	const uploads = new UploadManager(files);
	const backups = new BackupManager({
		allowInsecureTransfers: config.allowInsecureBackupUrls,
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

	const worlds = new WorldManager({
		files,
		game: {
			get config() {
				return game.config;
			},
			exclusive: (fn) => game.exclusive(() => fn()),
			get isRunning() {
				return game.isRunning;
			},
		},
	});
	const sftpServer = new SftpServer({
		authenticate: (params) => {
			if (!tunnel) {
				return Promise.reject(new Error("tunnel not started"));
			}
			return tunnel.request("sftp.auth", params);
		},
		canAuthenticate: () => tunnel?.supportsRequests ?? false,
		dataDir: config.dataDir,
		diskFull: () => (disk.latest?.usedPct ?? 0) >= DISK_FULL_PERCENT,
		keyDir: config.sftpHostKeyDir,
		onChange: () => health.changed(),
		owner,
	});
	const health = new HealthReporter({
		egress: () => checkEgress({ runtime: config.runtime }),
		emit: (event) => emit(event),
		sftp: () => {
			if (!sftpServer.available) {
				return null;
			}
			const status = sftpServer.status();
			return status.listening || game.config?.sftp?.enabled ? status : null;
		},
		snat: () => checkSnat({ runtime: config.runtime }),
	});
	const sftpAvailable = await sftpServer.init();
	sftp = sftpServer;
	const features = ADVERTISED_FEATURES.filter(
		(feature) => feature !== "sftp" || sftpAvailable
	);

	const shutdown = new HostShutdown({
		afterRemount: () => hardenDataVolume(config),
		dataDir: config.dataDir,
		resume: async () => {
			game.resumeAfterHostShutdown();
			health.start();
			stats.start();
			players.start();
			uploads.startTempSweeper();
			await applySftp(game.config?.sftp);
			health.changed();
		},
		runtime: config.runtime,
		stopGame: () => game.prepareHostShutdown(),
		suspend: async () => {
			players.stop();
			stats.stop();
			health.stop();
			await Promise.all([
				sftpServer
					.close()
					.catch((error) =>
						log.warn("could not close the SFTP listener", error)
					),
				uploads.suspend(),
			]);
		},
	});
	hostShutdown = shutdown;

	const ok = { ok: true } as const;
	const handlers: RpcHandlers = {
		"backup.create": (p) => backups.create(p.name, p.scheduleId),
		"backup.delete": (p) => backups.delete(p.id),
		"backup.fetch": (p) => backups.fetch(p),
		"backup.list": () => backups.list(),
		"backup.restore": (p) => withGrace(backups.restore(p.id), "backup.restore"),
		"backup.upload": (p) => backups.upload(p),
		"config.apply": (p) =>
			withGrace(game.applyConfig(p.config, p.restart), "config.apply"),
		"console.command": async (p) => {
			await game.sendCommand(p.command);
			players.invalidate();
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
		"fs.search": (p) => searchFiles(files, p),
		"fs.stat": (p) => files.stat(p.path),
		"fs.uploadAbort": (p) => uploads.abort(p.uploadId),
		"fs.uploadBegin": (p) => uploads.begin(p.path, p.size, p.streaming),
		"fs.uploadChunk": (p) => uploads.chunk(p.uploadId, p.offset, p.data),
		"fs.uploadEnd": (p) => uploads.end(p.uploadId, p.size),
		"fs.writeText": (p) => files.writeText(p.path, p.content),
		"game.reinstall": (p) =>
			withGrace(game.reinstall(p.wipeData), "game.reinstall"),
		"host.cancelShutdown": () => shutdown.cancel(),
		"host.prepareShutdown": (p) => shutdown.prepare(p),
		"players.list": () => players.list(),
		"power.kill": async () => {
			await game.kill();
			return ok;
		},
		"power.restart": () => withGrace(game.restart(), "power.restart"),
		"power.start": () => withGrace(game.start(), "power.start"),
		"power.stop": () => withGrace(game.stop(), "power.stop"),
		"sftp.revoke": async (p) => ({ closed: sftpServer.revoke(p.userIds) }),
		"sftp.status": async () => sftpServer.status(),
		"status.get": async () => ({
			config: game.config,
			state: game.state,
			stats: stats.latest,
		}),
		"world.activate": (p) => worlds.activate(p.name),
		"world.delete": (p) => worlds.delete(p.name),
		"world.import": (p) => worlds.import(p.path, p.name, p.activate),
		"world.list": (p) => worlds.list(p.sizes),
		"world.reset": (p) => worlds.reset(p.name, p.seed),
	};
	// v6 M1: mutating RPCs answer `busy` while the host is shutting down.
	const guardedHandlers = shutdown.guard(handlers);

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
				// The listener depends on this control plane's features (v4).
				applySftp(message.config.sftp).then(() => health.announce());
				game
					.onWelcome(message.config)
					.catch((error) => log.error("failed to apply welcome config", error));
				return;
			case "rpc":
				dispatchRpc(guardedHandlers, message.method, message.params).then(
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
			const [ips, egress] = await Promise.all([
				discoverPublicIps(config.metadataUrl),
				health.checkNow(),
			]);
			return {
				agentVersion: config.agentVersion,
				...(AGENT_BUILD_ID ? { buildId: AGENT_BUILD_ID } : {}),
				egress,
				features: [...features],
				hostname: hostname(),
				protocolVersion: AGENT_PROTOCOL_VERSION,
				publicIpv4: ips.ipv4,
				publicIpv6: ips.ipv6,
				serverId: config.serverId,
				snat: health.snat,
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
	health.start();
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
		health,
		players,
		sftp: sftpServer,
		shutdown: () => {
			shutdownPromise ??= (async () => {
				log.info("shutting down");
				stats.stop();
				players.stop();
				health.stop();
				await sftpServer.close().catch(() => undefined);
				try {
					await game.shutdown();
				} catch (error) {
					log.error("failed to stop game cleanly", error);
				}
				await uploads.close().catch(() => undefined);
				game.console.flush();
				await game.settled();
				// Give the final state/console events a moment to leave the socket.
				await new Promise((resolve) => setTimeout(resolve, 200));
				activeTunnel.stop();
			})();
			return shutdownPromise;
		},
		tunnel: activeTunnel,
		worlds,
	};
}
