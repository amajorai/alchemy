/**
 * The waker runtime: polls the control plane for the Floating IPs routed to
 * this VM, keeps them on the interface, answers status queries for each as
 * a sleeping server and asks the control plane to wake a server when a
 * player tries to join it.
 */
import { GAMES, type GameId } from "@alchemy/shared/games";
import type {
	WakeDisabledReason,
	WakeReason,
	WakeRequest,
	WakerAssignment,
	WakerPort,
} from "@alchemy/shared/waker";
import {
	WAKER_POLL_INTERVAL_SECONDS,
	wakerListenPorts,
} from "@alchemy/shared/waker";

import type { IpCommand } from "./addresses";
import { reconcileAddresses } from "./addresses";
import { randomUint64 } from "./bytes";
import type { ControlApi } from "./control";
import type { TcpConnectionHandler, TcpConnectionInfo } from "./listeners/tcp";
import { TcpListeners } from "./listeners/tcp";
import type { Datagram, UdpEndpoint } from "./listeners/udp";
import { UdpSockets } from "./listeners/udp";
import { createLogger } from "./log";
import { MinecraftJavaSession } from "./protocols/minecraft-java";
import { handleRaknetDatagram } from "./protocols/raknet";
import { ChallengeStore, handleSourceDatagram } from "./protocols/source";
import { KeyedTokenBucket } from "./rate-limit";
import { AssignmentRegistry } from "./registry";

const log = createLogger("waker");

/** UDP replies per source IP (burst and per second). */
export const UDP_REPLIES_PER_SOURCE_PER_SECOND = 20;
/** UDP replies for the whole waker per second (bandwidth ceiling). */
export const UDP_REPLIES_GLOBAL_PER_SECOND = 5000;
const MIN_POLL_SECONDS = 5;
const MAX_POLL_SECONDS = 300;
/** Re-poll this soon after a wake so the "waking" state is picked up. */
const POLL_AFTER_WAKE_MS = 2000;
const CHALLENGE_PRUNE_MS = 30_000;
const GLOBAL_BUCKET = "*";

/** A waker is unhealthy once its last successful poll is older than this many intervals. */
export const HEALTHY_POLL_INTERVALS = 3;

export interface WakerHealth {
	/** Floating IPs currently answered for. */
	assignments: number;
	/** ISO time of the last poll attempt; null before the first. */
	lastPollAt: string | null;
	/** Whether the last poll reached the control plane. */
	lastPollOk: boolean;
	/** Seconds since the last successful poll; null before the first. */
	lastSuccessfulPollAgeSec: number | null;
	ok: boolean;
	pollIntervalSec: number;
	running: boolean;
}

/** Counters of the UDP reply limiter and the wake debounce (tests, metrics). */
export interface WakerStats {
	/** UDP replies sent. */
	udpReplies: number;
	/** UDP replies dropped by the per-source or global rate limit. */
	udpRepliesLimited: number;
	/** Join attempts that did not POST a wake (already waking, debounced, blocked). */
	wakesSuppressed: number;
}

export interface WakeEvent {
	error?: string;
	ip: string;
	reason: WakeReason;
	status?: string;
}

export interface WakerOptions {
	/**
	 * Interface the Floating IPs are added to, or null to leave addresses
	 * alone (local dev, tests).
	 */
	addresses: { iface: string; ip?: IpCommand } | null;
	/** Local address the UDP sockets of an assignment bind (default: the IP itself). */
	bindAddress?: (ip: string) => string;
	/** Local port to bind for a catalog port (default: the same port; tests use 0). */
	bindPort?: (port: WakerPort) => number;
	control: ControlApi;
	/** Catalog ports to serve (default: {@link wakerListenPorts}). */
	listenPorts?: WakerPort[];
	/** Clock of the UDP reply rate limiters (default `Date.now`; tests inject one). */
	now?: () => number;
	/** Observe wake attempts (tests, metrics). */
	onWake?: (event: WakeEvent) => void;
	/** Override the poll interval (seconds) the control plane suggests. */
	pollIntervalSeconds?: number;
	registry?: AssignmentRegistry;
	/** Hostname of the TCP listeners (default 0.0.0.0). */
	tcpHostname?: string;
}

type PortRole = "game" | "rcon" | "sourcetv" | "other";

/** Role of a port for a game, from the catalog (`game`, `rcon`, …). */
export function portRole(
	gameId: GameId,
	port: number,
	protocol: "tcp" | "udp"
): PortRole {
	const entry = GAMES[gameId].ports.find(
		(p) => p.port === port && p.protocol === protocol
	);
	if (!entry) {
		return "other";
	}
	if (
		entry.name === "game" ||
		entry.name === "rcon" ||
		entry.name === "sourcetv"
	) {
		return entry.name;
	}
	return "other";
}

const servesPort = (
	assignment: WakerAssignment,
	port: number,
	protocol: "tcp" | "udp"
): boolean =>
	assignment.ports.some((p) => p.port === port && p.protocol === protocol);

/**
 * The reason a player is shown for a `disabled` assignment; undefined while
 * the server wakes on join (or when an older control plane sent none).
 */
export const disabledReasonOf = (
	assignment: WakerAssignment
): WakeDisabledReason | undefined =>
	assignment.state === "disabled" ? assignment.disabledReason : undefined;

/** Public game port of an assignment for a protocol (advertised in replies). */
const gamePort = (
	assignment: WakerAssignment,
	protocol: "tcp" | "udp",
	fallback: number
): number =>
	GAMES[assignment.gameId].ports.find(
		(p) => p.name === "game" && p.protocol === protocol
	)?.port ?? fallback;

export class Waker {
	readonly registry: AssignmentRegistry;
	readonly stats: WakerStats = {
		udpReplies: 0,
		udpRepliesLimited: 0,
		wakesSuppressed: 0,
	};
	private readonly options: WakerOptions;
	private readonly now: () => number;
	private readonly tcp: TcpListeners;
	private readonly udp: UdpSockets;
	private readonly challenges = new ChallengeStore();
	private readonly sourceLimiter = new KeyedTokenBucket({
		capacity: UDP_REPLIES_PER_SOURCE_PER_SECOND,
		refillPerSecond: UDP_REPLIES_PER_SOURCE_PER_SECOND,
	});
	private readonly globalLimiter = new KeyedTokenBucket({
		capacity: UDP_REPLIES_GLOBAL_PER_SECOND,
		refillPerSecond: UDP_REPLIES_GLOBAL_PER_SECOND,
	});
	private readonly serverGuids = new Map<string, bigint>();
	/** Bound local address -> assignment IP (identity in production). */
	private readonly localToIp = new Map<string, string>();
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private pruneTimer: ReturnType<typeof setInterval> | undefined;
	private pollIntervalMs = WAKER_POLL_INTERVAL_SECONDS * 1000;
	private polling: Promise<void> | undefined;
	private reconciling: Promise<void> = Promise.resolve();
	private running = false;
	private lastPollOk = false;
	private lastPollAt: number | null = null;
	private lastPollOkAt: number | null = null;

	constructor(options: WakerOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		this.registry = options.registry ?? new AssignmentRegistry();
		const ports = options.listenPorts ?? wakerListenPorts();
		this.tcp = new TcpListeners({
			bindPort: (port) => options.bindPort?.({ port, protocol: "tcp" }) ?? port,
			hostname: options.tcpHostname,
			onConnection: (info) => this.onTcpConnection(info),
			ports: ports.filter((p) => p.protocol === "tcp").map((p) => p.port),
		});
		this.udp = new UdpSockets((datagram) => this.onDatagram(datagram));
		if (options.pollIntervalSeconds !== undefined) {
			this.pollIntervalMs = options.pollIntervalSeconds * 1000;
		}
	}

	/** Whether the last poll reached the control plane. */
	get healthy(): boolean {
		return this.lastPollOk;
	}

	/**
	 * Health snapshot (`GET /healthz`, v3 H12). Healthy while running and
	 * the last successful poll is younger than {@link HEALTHY_POLL_INTERVALS}
	 * poll intervals (it keeps serving the last list across short outages).
	 */
	health(now: number = Date.now()): WakerHealth {
		const okAgeMs =
			this.lastPollOkAt === null ? null : Math.max(now - this.lastPollOkAt, 0);
		const ok =
			this.running &&
			okAgeMs !== null &&
			okAgeMs <= this.pollIntervalMs * HEALTHY_POLL_INTERVALS;
		return {
			assignments: this.registry.size,
			lastPollAt:
				this.lastPollAt === null
					? null
					: new Date(this.lastPollAt).toISOString(),
			lastPollOk: this.lastPollOk,
			lastSuccessfulPollAgeSec:
				okAgeMs === null ? null : Math.round(okAgeMs / 1000),
			ok,
			pollIntervalSec: Math.round(this.pollIntervalMs / 1000),
			running: this.running,
		};
	}

	/** Bound local port for a catalog TCP port (tests). */
	tcpPort(port: number): number | undefined {
		return this.tcp.boundPorts.get(port);
	}

	/** Bound local port for an assignment's catalog UDP port (tests). */
	udpPort(ip: string, port: number): number | undefined {
		return this.udp.boundPort(ip, port);
	}

	async start(): Promise<void> {
		if (this.running) {
			return;
		}
		this.running = true;
		this.tcp.start();
		this.pruneTimer = setInterval(() => {
			this.challenges.prune();
		}, CHALLENGE_PRUNE_MS);
		this.pruneTimer.unref?.();
		await this.refresh();
	}

	async stop(): Promise<void> {
		this.running = false;
		clearTimeout(this.pollTimer);
		clearInterval(this.pruneTimer);
		await this.polling;
		await this.reconciling;
		this.tcp.stop();
		this.udp.closeAll();
	}

	/** Poll the control plane now (coalesces concurrent calls) and reschedule. */
	refresh(): Promise<void> {
		if (this.polling) {
			return this.polling;
		}
		this.polling = this.pollOnce().finally(() => {
			this.polling = undefined;
			this.schedule(this.pollIntervalMs);
		});
		return this.polling;
	}

	private schedule(delayMs: number): void {
		if (!this.running) {
			return;
		}
		clearTimeout(this.pollTimer);
		this.pollTimer = setTimeout(() => {
			this.refresh().catch(() => undefined);
		}, delayMs);
	}

	private async pollOnce(): Promise<void> {
		this.lastPollAt = Date.now();
		try {
			const response = await this.options.control.assignments();
			this.lastPollOk = true;
			this.lastPollOkAt = Date.now();
			if (this.options.pollIntervalSeconds === undefined) {
				const seconds = Math.min(
					Math.max(response.pollIntervalSeconds, MIN_POLL_SECONDS),
					MAX_POLL_SECONDS
				);
				this.pollIntervalMs = seconds * 1000;
			}
			const change = this.registry.replace(response.assignments);
			if (
				change.added.length + change.changed.length + change.removed.length >
				0
			) {
				log.info("assignments updated", {
					added: change.added.map((a) => a.ip),
					changed: change.changed.map((a) => `${a.ip}:${a.state}`),
					removed: change.removed.map((a) => a.ip),
					total: this.registry.size,
				});
			}
		} catch (error) {
			// Keep serving the last good list.
			this.lastPollOk = false;
			log.warn("could not fetch assignments; keeping the last list", error);
		}
		await this.reconcile();
	}

	/** Interface addresses, then UDP sockets (serialized). */
	private reconcile(): Promise<void> {
		this.reconciling = this.reconciling.then(async () => {
			const assignments = this.registry.list();
			if (this.options.addresses) {
				try {
					await reconcileAddresses(
						this.options.addresses.iface,
						assignments.map((a) => a.ip),
						this.options.addresses.ip
					);
				} catch (error) {
					log.error("could not reconcile interface addresses", error);
				}
			}
			const endpoints = this.udpEndpoints(assignments);
			const failed = await this.udp.reconcile(endpoints);
			if (failed.length > 0 && this.running) {
				// Retry soon rather than waiting a full interval.
				this.schedule(Math.min(this.pollIntervalMs, POLL_AFTER_WAKE_MS * 2));
			}
		});
		return this.reconciling;
	}

	/** UDP endpoints for the current assignments (and the local -> IP map). */
	private udpEndpoints(assignments: readonly WakerAssignment[]): UdpEndpoint[] {
		const bindAddress = this.options.bindAddress ?? ((ip: string) => ip);
		const listen = new Set(
			(this.options.listenPorts ?? wakerListenPorts()).map(
				(p) => `${p.protocol}/${p.port}`
			)
		);
		this.localToIp.clear();
		const endpoints: UdpEndpoint[] = [];
		for (const assignment of assignments) {
			const local = bindAddress(assignment.ip);
			this.localToIp.set(local, assignment.ip);
			for (const port of assignment.ports) {
				if (port.protocol === "udp" && listen.has(`udp/${port.port}`)) {
					endpoints.push({
						bindAddress: local,
						bindPort: this.options.bindPort?.(port) ?? port.port,
						ip: assignment.ip,
						port: port.port,
					});
				}
			}
		}
		return endpoints;
	}

	private assignmentForLocal(
		localAddress: string
	): WakerAssignment | undefined {
		const ip = this.localToIp.get(localAddress) ?? localAddress;
		return this.registry.byIp(ip);
	}

	// ---- TCP -----------------------------------------------------------------

	private onTcpConnection(
		info: TcpConnectionInfo
	): TcpConnectionHandler | null {
		const assignment = this.assignmentForLocal(info.localAddress);
		if (!(assignment && servesPort(assignment, info.port, "tcp"))) {
			return null;
		}
		if (
			assignment.gameId !== "minecraft-java" ||
			portRole(assignment.gameId, info.port, "tcp") !== "game"
		) {
			// Source RCON (27015/tcp) and anything else: accept and close.
			return null;
		}
		const session = new MinecraftJavaSession({
			disabledReason: disabledReasonOf(assignment),
			maxPlayers: assignment.maxPlayers,
			state: assignment.state,
		});
		const remote = `${info.remoteAddress}:${info.remotePort}`;
		return {
			onData: (chunk) => {
				const step = session.push(chunk);
				if (step.wake) {
					this.requestWake(
						assignment.ip,
						"minecraft_login",
						remote,
						step.wake.username
					);
				}
				return { close: step.close, replies: step.replies };
			},
		};
	}

	// ---- UDP -----------------------------------------------------------------

	private allowReply(source: string): boolean {
		const now = this.now();
		const allowed =
			this.sourceLimiter.take(source, now) &&
			this.globalLimiter.take(GLOBAL_BUCKET, now);
		if (allowed) {
			this.stats.udpReplies += 1;
		} else {
			this.stats.udpRepliesLimited += 1;
		}
		return allowed;
	}

	private serverGuid(ip: string): bigint {
		let guid = this.serverGuids.get(ip);
		if (guid === undefined) {
			guid = randomUint64();
			this.serverGuids.set(ip, guid);
		}
		return guid;
	}

	private onDatagram(datagram: Datagram): Uint8Array | undefined {
		const { endpoint, remoteAddress, remotePort } = datagram;
		const assignment = this.registry.byIp(endpoint.ip);
		if (!(assignment && servesPort(assignment, endpoint.port, "udp"))) {
			return;
		}
		if (portRole(assignment.gameId, endpoint.port, "udp") !== "game") {
			// SourceTV and other auxiliary ports: no replies.
			return;
		}
		const remote = `${remoteAddress}:${remotePort}`;
		const { reply, wake } = this.answerDatagram(
			assignment,
			endpoint.port,
			datagram.data,
			remoteAddress
		);
		if (wake) {
			this.requestWake(assignment.ip, wake, remote);
		}
		if (reply && this.allowReply(remoteAddress)) {
			return reply;
		}
	}

	private answerDatagram(
		assignment: WakerAssignment,
		port: number,
		data: Uint8Array,
		source: string
	): { reply?: Uint8Array; wake?: WakeReason } {
		if (assignment.gameId === "tf2" || assignment.gameId === "cs2") {
			const result = handleSourceDatagram(data, {
				challenges: this.challenges,
				info: {
					disabledReason: disabledReasonOf(assignment),
					gameId: assignment.gameId,
					gamePort: gamePort(assignment, "udp", port),
					maxPlayers: assignment.maxPlayers,
					name: assignment.name,
				},
				source,
			});
			return {
				reply: result.reply,
				wake: result.wake ? "source_connect" : undefined,
			};
		}
		if (assignment.gameId === "minecraft-bedrock") {
			const result = handleRaknetDatagram(data, {
				disabledReason: disabledReasonOf(assignment),
				gamePort: gamePort(assignment, "udp", port),
				maxPlayers: assignment.maxPlayers,
				name: assignment.name,
				serverGuid: this.serverGuid(assignment.ip),
			});
			return {
				reply: result.reply,
				wake: result.wake ? "raknet_connect" : undefined,
			};
		}
		return {};
	}

	// ---- wake ----------------------------------------------------------------

	/** Ask the control plane to wake the server behind `ip` (debounced per IP). */
	requestWake(
		ip: string,
		reason: WakeReason,
		remote?: string,
		username?: string
	): void {
		const assignment = this.registry.byIp(ip);
		if (!assignment) {
			return;
		}
		if (!this.registry.claimWake(ip)) {
			this.stats.wakesSuppressed += 1;
			return;
		}
		const request: WakeRequest = {
			gameId: assignment.gameId,
			ip,
			reason,
			...(remote ? { remote: remote.slice(0, 64) } : {}),
			...(username ? { username } : {}),
		};
		log.info(
			`join attempt on ${ip} (${assignment.gameId}, ${reason}); waking`,
			{
				serverId: assignment.serverId,
				username,
			}
		);
		this.options.control
			.wake(request)
			.then((response) => {
				this.options.onWake?.({ ip, reason, status: response.status });
				switch (response.status) {
					case "queued":
					case "already_waking":
						this.registry.markWaking(ip);
						this.schedule(POLL_AFTER_WAKE_MS);
						break;
					case "rate_limited":
						this.registry.blockWakes(
							ip,
							Date.now() + (response.retryAfterSeconds ?? 30) * 1000
						);
						break;
					case "running":
						// The assignment is stale: the IP is about to move away.
						this.schedule(0);
						break;
					default:
						if (response.reason) {
							// Show the reason to the next players until the next poll.
							this.registry.markDisabled(ip, response.reason);
						}
						log.info(`wake of ${ip} rejected`, {
							message: response.message,
							reason: response.reason,
						});
				}
			})
			.catch((error: unknown) => {
				this.registry.releaseWake(ip);
				const message = error instanceof Error ? error.message : String(error);
				this.options.onWake?.({ error: message, ip, reason });
				log.warn(`wake request for ${ip} failed`, message);
			});
	}
}
