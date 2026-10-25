import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import type { ServerStatus } from "@alchemy/shared/api";
import { CRASH_CONSOLE_TAIL_LINES } from "@alchemy/shared/crashes";
import { idleHibernateAtMinutes, TRIAL } from "@alchemy/shared/plans";
import {
	type AgentEvent,
	type AgentHealthEvent,
	type AgentRequestMethod,
	type Backup,
	DISK_FULL_PERCENT,
	type DiskEvent,
	HEARTBEAT_INTERVAL_MS,
	hasAgentFeature,
	type Stats,
} from "@alchemy/shared/protocol";

import { createLogger, errorMessage } from "../lib/logger";
import { buildRuntimeConfig } from "../lib/runtime-config";
import { applyPendingConfig } from "../migrations/rcon-passwords";
import { observeWakeReady } from "../observability/wake-to-ready";
import { IDLE_HIBERNATE_REASON, type JobQueue } from "../provisioner/queue";
import type { ServerBus } from "../realtime/bus";
import { logActivity } from "../services/activity";
import {
	type RecordedCrash,
	recordCrashIncident,
} from "../services/crash-incidents";
import { queueNetworkRedeploy } from "../services/network";
import type { ServerStore } from "../services/server-store";
import type {
	ConnectionMeta,
	HelloMessage,
	TunnelHooks,
	TunnelHub,
} from "./hub";
import { RpcError } from "./rpc";

const log = createLogger("tunnel.hooks");

/** Statuses the hello of a connected agent may advance to installing/active. */
const ADVANCE_ON_HELLO: ReadonlySet<ServerStatus> = new Set([
	"queued",
	"provisioning",
	"waking",
	"installing",
	"active",
	"unreachable",
	"error",
]);

/** Statuses in which an agent may connect at all. */
const REJECT_HELLO: ReadonlySet<ServerStatus> = new Set([
	"deleted",
	"pending_payment",
]);

const LAST_SEEN_THROTTLE_MS = 60_000;
/** itzg / vanilla: `Starting minecraft server version 26.3` (v4 F7). */
const STARTING_VERSION = /Starting minecraft server version ([\w.+-]{1,32})/;
const CONSOLE_SEED_LINES = 500;

/** Fields persisted when an agent says hello. */
export function helloUpdate(
	server: GameServerDoc,
	hello: HelloMessage,
	meta: ConnectionMeta
): Record<string, unknown> {
	const set: Record<string, unknown> = {
		// v4 F4: what the fleet view shows; health events refresh egress.
		agent: {
			buildId: hello.buildId ?? null,
			connectedAt: new Date(),
			egress: hello.egress ?? null,
			egressCheckedAt: hello.egress ? new Date() : null,
			// v6 H1: SNAT of game egress to the Floating IP (newer agents).
			...(hello.snat ? { snat: hello.snat } : {}),
			features: meta.features ?? [],
			hostname: hello.hostname,
			protocolVersion: hello.protocolVersion,
			sftpFingerprint: server.agent?.sftpFingerprint ?? null,
			version: hello.agentVersion,
		},
		agentConnected: true,
		// The provisioner's stack outputs (DNS name, Floating IP) are authoritative;
		// the agent's OS hostname and Hetzner metadata /public-ipv4 (the VM's
		// ephemeral primary IP) only fill in when nothing was recorded (local/dev).
		hostname: server.hostname || hello.hostname || null,
		lastSeenAt: new Date(),
		powerState: hello.state,
	};
	if (hello.publicIpv4 && !server.ipv4) {
		set.ipv4 = hello.publicIpv4;
	}
	if (hello.publicIpv6) {
		set.ipv6 = hello.publicIpv6;
	}
	// v3 H10: the VM's own addresses, for AGENT_IP_BINDING on reconnects.
	set.agentPublicIpv4 = hello.publicIpv4 ?? null;
	if (meta.remoteIp) {
		set.agentRemoteIp = meta.remoteIp;
	}
	if (meta.usedNextToken && server.agentTokenHashNext) {
		set.agentTokenHash = server.agentTokenHashNext;
		set.agentTokenHashNext = null;
	}
	if (
		server.desiredState === "running" &&
		ADVANCE_ON_HELLO.has(server.status)
	) {
		set.status = hello.state === "installing" ? "installing" : "active";
		set.statusMessage = null;
	}
	return set;
}

/**
 * v5 B7: the agent reports why a game stayed stopped (e.g. "Minecraft
 * EULA not accepted"); show it until the next state change.
 */
function eulaStatusMessage(
	server: Pick<GameServerDoc, "status" | "statusMessage">,
	event: { reason?: string | null; state: string }
): { statusMessage?: string | null } {
	if (event.state === "stopped" && event.reason && server.status === "active") {
		return { statusMessage: event.reason };
	}
	if (
		event.state === "running" &&
		server.status === "active" &&
		EULA_STOP_REASON.test(server.statusMessage ?? "")
	) {
		return { statusMessage: null };
	}
	return {};
}

/** v4 services the tunnel feeds (all optional). */
export interface AgentHookObservers {
	/** Backup events (F2: mirrored into backup records, offsite copies). */
	onBackup?: (serverId: string, backup: Backup) => Promise<void> | void;
	/** Agent -> control requests (`sftp.auth`, F9). */
	onRequest?: (
		serverId: string,
		method: AgentRequestMethod,
		params: unknown,
		meta: ConnectionMeta
	) => Promise<unknown>;
	/** Per-minute metrics aggregation (F11). */
	onStats?: (serverId: string, stats: Stats) => void;
}

export interface AgentHooksDeps {
	bus: ServerBus;
	getHub: () => TunnelHub;
	/** v4 observers (metrics, agent requests). */
	observers?: AgentHookObservers;
	queue: JobQueue;
	/** Platform secret for generated-secret fallbacks (v3 H1; v7: `config.runtimeSecret`). */
	secret?: string | null;
	store: ServerStore;
	/** Offline grace before a running server is marked unreachable (default 3 heartbeats). */
	unreachableAfterMs?: number;
}

/** v5 B7: the agent's stop reason for a game held back by its EULA. */
const EULA_STOP_REASON = /EULA not accepted/i;

/**
 * v5 H3: whether an idle server may hibernate now: at the first
 * `vmCreatedAt + k×60 − 5` minutes at or after its idle timeout ran out
 * (`idleHibernateAtMinutes`). Without `vmCreatedAt` (pre-v5 VMs) at once.
 */
export function idleHibernateDue(
	vmCreatedAt: Date | null | undefined,
	idleSeconds: number,
	idleMinutes: number,
	now = Date.now()
): boolean {
	if (!vmCreatedAt) {
		return true;
	}
	const vmMinutes = (now - new Date(vmCreatedAt).getTime()) / 60_000;
	const expiredAt = vmMinutes - (idleSeconds - idleMinutes * 60) / 60;
	return vmMinutes >= idleHibernateAtMinutes(Math.max(0, expiredAt));
}

/** Mongo-backed implementation of the tunnel hooks. */
export function createAgentHooks(deps: AgentHooksDeps): TunnelHooks {
	const { bus, queue, store } = deps;
	const lastSeenWrite = new Map<string, number>();
	const offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Servers waking from hibernation whose game must be started once welcomed. */
	const startAfterWake = new Set<string>();
	const graceMs = deps.unreachableAfterMs ?? HEARTBEAT_INTERVAL_MS * 3;

	const touchLastSeen = async (serverId: string) => {
		const now = Date.now();
		if (now - (lastSeenWrite.get(serverId) ?? 0) < LAST_SEEN_THROTTLE_MS) {
			return;
		}
		lastSeenWrite.set(serverId, now);
		await GameServer.updateOne(
			{ _id: serverId },
			{ $set: { lastSeenAt: new Date(now) } }
		).exec();
	};

	const onIdle = async (serverId: string, idleSeconds: number) => {
		const server = await store.findById(serverId);
		// v4 F10: trial servers always auto-hibernate after TRIAL.idleMinutes.
		const trial = server?.trial?.active === true;
		const enabled = trial || server?.autoHibernate?.enabled;
		if (!(server && enabled) || server.desiredState !== "running") {
			return;
		}
		const idleMinutes = trial
			? TRIAL.idleMinutes
			: server.autoHibernate.idleMinutes;
		if (server.status !== "active" || idleSeconds < idleMinutes * 60) {
			return;
		}
		// v5 H3: Hetzner bills the started hour anyway, so a paid server
		// sleeps just before its VM's hour ends (trials: right away).
		if (
			!(trial || idleHibernateDue(server.vmCreatedAt, idleSeconds, idleMinutes))
		) {
			return;
		}
		if (await queue.hasPendingJob(serverId)) {
			return;
		}
		const updated = await store.update(
			serverId,
			{
				$set: {
					desiredState: "hibernated",
					statusMessage: "Hibernating: no players online",
				},
			},
			{ desiredState: "running", status: "active" }
		);
		if (!updated) {
			return;
		}
		// v5 H3: the round-up ends at the hour this was decided in.
		await queue.enqueue(serverId, "hibernate", {
			context: { reason: IDLE_HIBERNATE_REASON },
		});
		await logActivity({
			message: `Auto-hibernating after ${Math.round(idleSeconds / 60)} idle minutes`,
			metadata: { idleSeconds },
			serverId,
			type: "server.auto_hibernate",
		});
	};

	/**
	 * v7 P1: store the crash as an incident (console tail from the bus,
	 * crash report from agents with `crash-report`). Never blocks the state
	 * update: failures are logged and yield null.
	 */
	const storeCrash = async (
		server: GameServerDoc,
		event: Extract<AgentEvent, { event: "state" }>
	): Promise<RecordedCrash | null> => {
		const serverId = server._id.toString();
		try {
			return await recordCrashIncident({
				consoleLines: bus.consoleTail(serverId, CRASH_CONSOLE_TAIL_LINES),
				crashReport: event.crashReport ?? null,
				secret: deps.secret,
				server,
			});
		} catch (error) {
			log.warn("failed to store crash incident", {
				error: errorMessage(error),
				serverId,
			});
			return null;
		}
	};

	const onState = async (
		serverId: string,
		event: Extract<AgentEvent, { event: "state" }>
	) => {
		bus.publish(serverId, { state: event.state, type: "power" });
		const server = await store.findById(serverId);
		if (!server) {
			return;
		}
		const set: Record<string, unknown> = {
			lastSeenAt: new Date(),
			powerState: event.state,
		};
		if (server.status === "installing" && event.state !== "installing") {
			set.status = "active";
			set.statusMessage = null;
		} else if (server.status === "active" && event.state === "installing") {
			set.status = "installing";
		}
		Object.assign(set, eulaStatusMessage(server, event));
		if (event.state === "running") {
			await observeWakeReady(serverId).catch(() => null);
		}
		if (event.state === "crashed") {
			const crash = await storeCrash(server, event);
			await logActivity({
				message: `Game crashed${event.reason ? `: ${event.reason}` : ""}`,
				// v7 P1: the notifier names the likely cause from `signatures`.
				...(crash
					? {
							metadata: {
								incidentId: crash.incident._id.toString(),
								occurrences: crash.incident.occurrences,
								signatures: crash.incident.signatureIds,
							},
						}
					: {}),
				serverId,
				type: "power.crashed",
			});
		}
		await store.update(serverId, { $set: set });
	};

	const onBackup = async (serverId: string, backup: Backup) => {
		bus.publish(serverId, { backup, type: "backup" });
		try {
			await deps.observers?.onBackup?.(serverId, backup);
		} catch (error) {
			log.warn("backup observer failed", {
				error: errorMessage(error),
				serverId,
			});
		}
		if (backup.status !== "ready" && backup.status !== "failed") {
			return;
		}
		const failure = backup.error ? `: ${backup.error}` : "";
		await logActivity({
			message:
				backup.status === "ready"
					? `Backup "${backup.name}" completed`
					: `Backup "${backup.name}" failed${failure}`,
			metadata: { backupId: backup.id, sizeBytes: backup.sizeBytes },
			serverId,
			type: `backup.${backup.status}`,
		});
	};

	/** Last disk level reported per server (activity only on changes). */
	const diskLevels = new Map<string, DiskEvent["level"]>();

	const onDisk = async (serverId: string, event: DiskEvent) => {
		// v3 H9: only agents advertising "disk-events" send these.
		if (!deps.getHub().hasFeature(serverId, "disk-events")) {
			return;
		}
		bus.setDisk(serverId, {
			at: new Date().toISOString(),
			level: event.level,
			type: "disk",
			usedPct: event.usedPct,
		});
		const previous = diskLevels.get(serverId) ?? null;
		diskLevels.set(serverId, event.level);
		if (previous === event.level) {
			return;
		}
		const usedPct = Math.round(event.usedPct * 10) / 10;
		if (event.level === null) {
			await logActivity({
				message: `Disk usage back to normal (${usedPct}% used)`,
				metadata: { level: null, usedPct },
				serverId,
				type: "server.disk_ok",
			});
			return;
		}
		// A lower level than before is easing, not a new alert (the notifier
		// skips those too).
		const easing = previous !== null && event.level < previous;
		await logActivity({
			message: easing
				? `Disk usage easing (${usedPct}% used, now below the ${previous}% threshold)`
				: `Disk ${usedPct}% full (threshold ${event.level}%)${event.level >= DISK_FULL_PERCENT ? ": uploads, extracts and backups are refused until space is freed" : ""}`,
			metadata: { level: event.level, previousLevel: previous, usedPct },
			serverId,
			type: "server.disk_low",
		});
	};

	/** v4 F4/F9: egress and SFTP state of agents with "agent-health". */
	const onHealth = async (serverId: string, event: AgentHealthEvent) => {
		if (!deps.getHub().hasFeature(serverId, "agent-health")) {
			return;
		}
		const set: Record<string, unknown> = {
			"agent.egress": event.egress,
			"agent.egressCheckedAt": new Date(),
			...(event.snat ? { "agent.snat": event.snat } : {}),
		};
		if (event.sftp?.hostKeyFingerprint) {
			set["agent.sftpFingerprint"] = event.sftp.hostKeyFingerprint;
		}
		await GameServer.updateOne(
			{ _id: serverId, agent: { $type: "object" } },
			{ $set: set }
		).exec();
		if (event.egress === "missing") {
			log.warn("agent reports missing egress rules", { serverId });
		}
		if (event.snat === "missing") {
			log.warn("agent reports missing SNAT rules", { serverId });
		}
	};

	/** v4 F7: remember the Minecraft version the world last ran with. */
	const onConsole = async (serverId: string, lines: string[]) => {
		for (const line of lines) {
			if (!line.includes("Starting minecraft server version")) {
				continue;
			}
			const version = STARTING_VERSION.exec(line)?.[1];
			if (version) {
				await GameServer.updateOne(
					{ _id: serverId, lastRunVersion: { $ne: version } },
					{ $set: { lastRunVersion: version } }
				).exec();
			}
		}
	};

	const handleEvent = async (serverId: string, event: AgentEvent) => {
		switch (event.event) {
			case "console":
				bus.appendConsole(serverId, event.lines);
				await onConsole(serverId, event.lines);
				return;
			case "stats":
				bus.setStats(serverId, event.stats);
				deps.observers?.onStats?.(serverId, event.stats);
				await touchLastSeen(serverId);
				return;
			case "health":
				await onHealth(serverId, event);
				return;
			case "state":
				await onState(serverId, event);
				return;
			case "install":
				bus.publish(serverId, {
					message: event.message,
					progress: event.progress,
					type: "install",
				});
				return;
			case "backup":
				await onBackup(serverId, event.backup);
				return;
			case "idle":
				await onIdle(serverId, event.idleSeconds);
				return;
			case "players":
				bus.setPlayers(serverId, event.players);
				if (event.players.online > 0) {
					await touchLastSeen(serverId);
				}
				return;
			case "disk":
				await onDisk(serverId, event);
				return;
			default:
				return;
		}
	};

	return {
		async onDisconnect(serverId, reason) {
			lastSeenWrite.delete(serverId);
			await store.update(serverId, {
				$set: { agentConnected: false, lastSeenAt: new Date() },
			});
			log.info("agent disconnected", { reason, serverId });
			clearTimeout(offlineTimers.get(serverId));
			const timer = setTimeout(() => {
				offlineTimers.delete(serverId);
				if (deps.getHub().isConnected(serverId)) {
					return;
				}
				store
					.update(
						serverId,
						{
							$set: {
								status: "unreachable",
								statusMessage: "The server's agent stopped responding",
							},
						},
						{
							desiredState: "running",
							status: { $in: ["active", "installing"] },
						}
					)
					.catch((error) =>
						log.warn("failed to mark unreachable", {
							error: errorMessage(error),
						})
					);
			}, graceMs);
			timer.unref?.();
			offlineTimers.set(serverId, timer);
		},

		onEvent: handleEvent,

		async onHello(serverId, hello, meta) {
			const server = await store.findById(serverId);
			if (!server || REJECT_HELLO.has(server.status)) {
				return null;
			}
			clearTimeout(offlineTimers.get(serverId));
			// v3 H9: a new agent session re-announces a raised disk level after
			// welcome; anything cached from the previous session is stale.
			bus.clearDisk(serverId);
			diskLevels.delete(serverId);
			const set = helloUpdate(server, hello, meta);
			// Hibernation stops the game (persisted by the agent as the desired state);
			// waking must start it again.
			if (
				server.status === "waking" &&
				server.desiredState === "running" &&
				(hello.state === "stopped" || hello.state === "crashed")
			) {
				startAfterWake.add(serverId);
			}
			const updated = await store.update(serverId, { $set: set });
			if (hello.state === "running") {
				await observeWakeReady(serverId).catch(() => null);
			}
			// v4 F9: the agent gained SFTP support: open the firewall port.
			const hadSftp = (server.agent?.features ?? []).includes("sftp");
			if (
				server.sftpEnabled &&
				!hadSftp &&
				hasAgentFeature(meta.features, "sftp")
			) {
				await queueNetworkRedeploy(
					{ queue },
					updated ?? server,
					"sftp_available"
				).catch(() => undefined);
			}
			return buildRuntimeConfig(updated ?? server, {
				features: meta.features,
				secret: deps.secret,
			});
		},

		async onReady(serverId) {
			const current = await store.findById(serverId);
			if (current?.configApplyPending) {
				applyPendingConfig(
					{ hub: deps.getHub(), secret: deps.secret ?? "", store },
					current
				).catch(() => undefined);
			}
			if (startAfterWake.delete(serverId)) {
				deps
					.getHub()
					.call(serverId, "power.start", {})
					.catch((error) =>
						log.warn("failed to start game after wake", {
							error: errorMessage(error),
							serverId,
						})
					);
			}
			if (bus.consoleSize(serverId) > 0) {
				return;
			}
			try {
				const { lines } = await deps
					.getHub()
					.call(serverId, "console.history", { lines: CONSOLE_SEED_LINES });
				if (bus.consoleSize(serverId) === 0) {
					bus.seedConsole(serverId, lines);
				}
			} catch (error) {
				log.debug("console seed failed", {
					error: errorMessage(error),
					serverId,
				});
			}
		},

		async onRequest(serverId, method, params, meta) {
			const handler = deps.observers?.onRequest;
			if (!(handler && hasAgentFeature(meta.features, "agent-requests"))) {
				throw new RpcError("unsupported", `Unsupported request ${method}`);
			}
			return await handler(serverId, method, params, meta);
		},

		async onViolation(serverId, reason) {
			log.warn("agent tunnel closed for protocol violations", {
				reason,
				serverId,
			});
			await store.update(
				serverId,
				{
					$set: {
						agentConnected: false,
						status: "unreachable",
						statusMessage:
							"The server's agent was disconnected for flooding the control plane",
					},
				},
				{ desiredState: "running", status: { $in: ["active", "installing"] } }
			);
			await logActivity({
				message: `Agent tunnel closed: ${reason}`,
				metadata: { reason },
				serverId,
				type: "security.tunnel_violation",
			});
		},
	};
}
