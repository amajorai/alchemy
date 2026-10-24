import type { EgressStatus } from "@alchemy/shared/fleet";
import type { AgentHealthEvent } from "@alchemy/shared/protocol";
import {
	EGRESS_CHECK_INTERVAL_MS,
	GAME_NETWORK_BRIDGE_INTERFACE,
	GAME_NETWORK_NAME,
	HEALTH_EVENT_MIN_INTERVAL_MS,
} from "@alchemy/shared/protocol";
import type { SftpStatus } from "@alchemy/shared/sftp";
import { createLogger } from "./log";
import { type ExecResult, exec } from "./util";

const log = createLogger("health");

/** The chain the alchemy-egress script installs (v3 H4). */
export const EGRESS_CHAIN = "ALCHEMY-EGRESS";
const CHECK_TIMEOUT_MS = 15_000;
const NO_VALUE = "<no value>";

export type CommandRunner = (args: string[]) => Promise<ExecResult>;

export interface EgressCheckOptions {
	/** Whether the agent runs as root (iptables needs it). Injected for tests. */
	root?: boolean;
	/** Runs a command; throws when the binary is missing. Injected for tests. */
	run?: CommandRunner;
	runtime: "docker" | "process";
}

const defaultRun: CommandRunner = (args) =>
	exec(args, { timeoutMs: CHECK_TIMEOUT_MS });

/**
 * Linux interface of the game network bridge: the name docker reports for
 * the `alchemy` network (`com.docker.network.bridge.name`, else
 * `br-<id12>`), falling back to {@link GAME_NETWORK_BRIDGE_INTERFACE}.
 * Mirrors the lookup in the alchemy-egress script.
 */
async function gameBridge(run: CommandRunner): Promise<string> {
	try {
		const named = await run([
			"docker",
			"network",
			"inspect",
			"-f",
			'{{index .Options "com.docker.network.bridge.name"}}',
			GAME_NETWORK_NAME,
		]);
		const name = named.stdout.trim();
		if (named.code === 0 && name !== "" && name !== NO_VALUE) {
			return name;
		}
		const byId = await run([
			"docker",
			"network",
			"inspect",
			"-f",
			"{{.Id}}",
			GAME_NETWORK_NAME,
		]);
		const id = byId.stdout.trim();
		if (byId.code === 0 && id.length >= 12) {
			return `br-${id.slice(0, 12)}`;
		}
	} catch {
		// docker missing: use the default name.
	}
	return GAME_NETWORK_BRIDGE_INTERFACE;
}

/**
 * Whether the container egress policy is in place (v4 F4): the
 * ALCHEMY-EGRESS chain exists and DOCKER-USER jumps to it for the game
 * bridge. `unknown` for the process runtime, without root, or without
 * iptables. Never throws.
 */
export async function checkEgress(
	options: EgressCheckOptions
): Promise<EgressStatus> {
	const isRoot =
		options.root ??
		(typeof process.getuid === "function" && process.getuid() === 0);
	if (options.runtime !== "docker" || !isRoot) {
		return "unknown";
	}
	const run = options.run ?? defaultRun;
	try {
		const chain = await run(["iptables", "-w", "-nL", EGRESS_CHAIN]);
		if (chain.code !== 0) {
			return "missing";
		}
		const bridge = await gameBridge(run);
		const jump = await run([
			"iptables",
			"-w",
			"-C",
			"DOCKER-USER",
			"-i",
			bridge,
			"-j",
			EGRESS_CHAIN,
		]);
		return jump.code === 0 ? "active" : "missing";
	} catch (error) {
		log.debug("iptables unavailable", error);
		return "unknown";
	}
}

export interface HealthReporterOptions {
	/** Egress check (default {@link checkEgress}). */
	egress: () => Promise<EgressStatus>;
	/** Sends a `health` event (through the tunnel). */
	emit: (event: AgentHealthEvent) => void;
	/** Interval of the periodic egress check (default EGRESS_CHECK_INTERVAL_MS). */
	intervalMs?: number;
	/** Minimum spacing of events (default HEALTH_EVENT_MIN_INTERVAL_MS). */
	minIntervalMs?: number;
	/** Current SFTP listener state; null when SFTP is not available. */
	sftp: () => SftpStatus | null;
}

function sameSftp(a: SftpStatus | null, b: SftpStatus | null): boolean {
	return (
		a === b ||
		(a !== null &&
			b !== null &&
			a.hostKeyFingerprint === b.hostKeyFingerprint &&
			a.listening === b.listening &&
			a.port === b.port &&
			a.sessions === b.sessions)
	);
}

/**
 * Host health (v4 F4/F9, feature "agent-health"): re-checks the egress
 * rules every EGRESS_CHECK_INTERVAL_MS and sends a `health` event when the
 * egress or SFTP state changes, at most once per
 * HEALTH_EVENT_MIN_INTERVAL_MS (changes inside the window are coalesced
 * into one event carrying the latest state).
 */
export class HealthReporter {
	private readonly options: HealthReporterOptions;
	private egressStatus: EgressStatus = "unknown";
	private lastSent: AgentHealthEvent | null = null;
	private lastSentAt = 0;
	private interval: ReturnType<typeof setInterval> | null = null;
	private deferred: ReturnType<typeof setTimeout> | null = null;
	private checking: Promise<EgressStatus> | null = null;

	constructor(options: HealthReporterOptions) {
		this.options = options;
	}

	/** The latest egress result. */
	get egress(): EgressStatus {
		return this.egressStatus;
	}

	/** The event describing the current state. */
	current(): AgentHealthEvent {
		return {
			egress: this.egressStatus,
			event: "health",
			sftp: this.options.sftp(),
		};
	}

	/** Re-check the egress rules now (concurrent calls share one check). */
	checkNow(): Promise<EgressStatus> {
		this.checking ??= this.options
			.egress()
			.catch(() => "unknown" as const)
			.then((status) => {
				this.egressStatus = status;
				return status;
			})
			.finally(() => {
				this.checking = null;
			});
		return this.checking;
	}

	start(): void {
		if (this.interval) {
			return;
		}
		this.interval = setInterval(() => {
			this.checkNow()
				.then(() => this.changed())
				.catch(() => undefined);
		}, this.options.intervalMs ?? EGRESS_CHECK_INTERVAL_MS);
	}

	stop(): void {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = null;
		}
		if (this.deferred) {
			clearTimeout(this.deferred);
			this.deferred = null;
		}
	}

	/**
	 * After each `welcome`: send the current state once, so a control plane
	 * that (re)connected learns the SFTP fingerprint without waiting for a
	 * change (`hello` only carries the egress status).
	 */
	announce(): void {
		const next = this.current();
		const previous = this.lastSent;
		const justSent =
			previous !== null &&
			previous.egress === next.egress &&
			sameSftp(previous.sftp, next.sftp) &&
			Date.now() - this.lastSentAt <
				(this.options.minIntervalMs ?? HEALTH_EVENT_MIN_INTERVAL_MS);
		if (!justSent) {
			this.send(next);
		}
	}

	/** Something may have changed: send an event now or at the end of the window. */
	changed(): void {
		const next = this.current();
		const previous = this.lastSent;
		if (
			previous &&
			previous.egress === next.egress &&
			sameSftp(previous.sftp, next.sftp)
		) {
			return;
		}
		const wait =
			this.lastSentAt +
			(this.options.minIntervalMs ?? HEALTH_EVENT_MIN_INTERVAL_MS) -
			Date.now();
		if (wait <= 0) {
			this.send(next);
			return;
		}
		this.deferred ??= setTimeout(() => {
			this.deferred = null;
			this.changed();
		}, wait);
	}

	private send(event: AgentHealthEvent): void {
		if (this.deferred) {
			clearTimeout(this.deferred);
			this.deferred = null;
		}
		this.lastSent = event;
		this.lastSentAt = Date.now();
		this.options.emit(event);
	}
}
