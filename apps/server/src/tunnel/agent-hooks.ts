import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import type { ServerStatus } from "@alchemy/shared/api";
import {
	type AgentEvent,
	type Backup,
	HEARTBEAT_INTERVAL_MS,
} from "@alchemy/shared/protocol";

import { createLogger, errorMessage } from "../lib/logger";
import { buildRuntimeConfig } from "../lib/runtime-config";
import type { JobQueue } from "../provisioner/queue";
import type { ServerBus } from "../realtime/bus";
import { logActivity } from "../services/activity";
import type { ServerStore } from "../services/server-store";
import type {
	ConnectionMeta,
	HelloMessage,
	TunnelHooks,
	TunnelHub,
} from "./hub";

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
const CONSOLE_SEED_LINES = 500;

/** Fields persisted when an agent says hello. */
export function helloUpdate(
	server: GameServerDoc,
	hello: HelloMessage,
	meta: ConnectionMeta
): Record<string, unknown> {
	const set: Record<string, unknown> = {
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

export interface AgentHooksDeps {
	bus: ServerBus;
	getHub: () => TunnelHub;
	queue: JobQueue;
	store: ServerStore;
	/** Offline grace before a running server is marked unreachable (default 3 heartbeats). */
	unreachableAfterMs?: number;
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
		if (!server?.autoHibernate?.enabled || server.desiredState !== "running") {
			return;
		}
		if (
			server.status !== "active" ||
			idleSeconds < server.autoHibernate.idleMinutes * 60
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
		await queue.enqueue(serverId, "hibernate");
		await logActivity({
			message: `Auto-hibernating after ${Math.round(idleSeconds / 60)} idle minutes`,
			metadata: { idleSeconds },
			serverId,
			type: "server.auto_hibernate",
		});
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
		if (event.state === "crashed") {
			await logActivity({
				message: `Game crashed${event.reason ? `: ${event.reason}` : ""}`,
				serverId,
				type: "power.crashed",
			});
		}
		await store.update(serverId, { $set: set });
	};

	const onBackup = async (serverId: string, backup: Backup) => {
		bus.publish(serverId, { backup, type: "backup" });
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

	const handleEvent = async (serverId: string, event: AgentEvent) => {
		switch (event.event) {
			case "console":
				bus.appendConsole(serverId, event.lines);
				return;
			case "stats":
				bus.setStats(serverId, event.stats);
				await touchLastSeen(serverId);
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
			return buildRuntimeConfig(updated ?? server);
		},

		async onReady(serverId) {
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
	};
}
