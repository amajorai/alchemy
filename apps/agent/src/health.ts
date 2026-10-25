import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { EgressStatus, SnatStatus } from "@alchemy/shared/fleet";
import {
	EGRESS_ENV_PATH,
	SNAT_CHAIN,
	SNAT_ENV_KEY,
} from "@alchemy/shared/fleet";
import type { AgentHealthEvent } from "@alchemy/shared/protocol";
import {
	EGRESS_CHECK_INTERVAL_MS,
	GAME_NETWORK_BRIDGE_INTERFACE,
	GAME_NETWORK_NAME,
	HEALTH_EVENT_MIN_INTERVAL_MS,
} from "@alchemy/shared/protocol";
import type { SftpStatus } from "@alchemy/shared/sftp";
import { isErrno } from "./errors";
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

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
const QUOTED = /^(["'])(.*)\1$/;
const WHITESPACE = /\s+/;

/** Parse a systemd `EnvironmentFile` (KEY=VALUE lines, `#` comments, optional quotes). */
export function parseEnvFile(text: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const line of text.split("\n")) {
		if (line.trim().startsWith("#")) {
			continue;
		}
		const match = ENV_LINE.exec(line);
		const key = match?.[1];
		if (!key) {
			continue;
		}
		const raw = match[2] ?? "";
		env[key] = QUOTED.exec(raw)?.[2] ?? raw;
	}
	return env;
}

/** Reads {@link EGRESS_ENV_PATH}; null when the file does not exist. */
export type EgressEnvReader = () => Promise<string | null>;

const defaultReadEgressEnv: EgressEnvReader = async () => {
	try {
		return await readFile(EGRESS_ENV_PATH, "utf8");
	} catch (error) {
		if (isErrno(error, "ENOENT")) {
			return null;
		}
		throw error;
	}
};

/**
 * The Floating IPv4 game egress is SNATed to ({@link SNAT_ENV_KEY} in
 * {@link EGRESS_ENV_PATH}, v6 H1); null when unset or invalid. Throws when
 * the file exists but cannot be read.
 */
export async function readSnatIpv4(
	readEnv: EgressEnvReader = defaultReadEgressEnv
): Promise<string | null> {
	const text = await readEnv();
	const value = text === null ? "" : (parseEnvFile(text)[SNAT_ENV_KEY] ?? "");
	return isIP(value) === 4 ? value : null;
}

export interface SnatCheckOptions extends EgressCheckOptions {
	/** Reads the egress env file (default {@link EGRESS_ENV_PATH}). Injected for tests. */
	readEnv?: EgressEnvReader;
}

/** Whether `iptables -S <chain>` output SNATs to `ip`. */
export function hasSnatRule(rules: string, ip: string): boolean {
	return rules.split("\n").some((line) => {
		const words = line.trim().split(WHITESPACE);
		const target = words.indexOf("-j");
		const to = words.indexOf("--to-source");
		return (
			words[0] === "-A" &&
			words[target + 1] === "SNAT" &&
			to !== -1 &&
			words[to + 1] === ip
		);
	});
}

/**
 * Whether the first rule of `iptables -t nat -S POSTROUTING` jumps to
 * {@link SNAT_CHAIN}, i.e. ahead of Docker's MASQUERADE (which Docker inserts
 * at position 1 whenever it recreates a network's rules).
 */
export function hasSnatJump(rules: string): boolean {
	const first = rules
		.split("\n")
		.map((line) => line.trim().split(WHITESPACE))
		.find((words) => words[0] === "-A" && words[1] === "POSTROUTING");
	if (!first) {
		return false;
	}
	const target = first.indexOf("-j");
	return target !== -1 && first[target + 1] === SNAT_CHAIN;
}

/**
 * v6 H1: whether game egress is SNATed to the Floating IP. `off` without
 * {@link SNAT_ENV_KEY}; `active` when the `nat` chain {@link SNAT_CHAIN}
 * SNATs to that address and the first POSTROUTING rule jumps to it; `missing` otherwise;
 * `unknown` for the process runtime, without root or iptables, or when the
 * env file is unreadable. Never throws.
 */
export async function checkSnat(
	options: SnatCheckOptions
): Promise<SnatStatus> {
	if (options.runtime !== "docker") {
		return "unknown";
	}
	let ip: string | null;
	try {
		ip = await readSnatIpv4(options.readEnv);
	} catch (error) {
		log.debug("egress env unreadable", error);
		return "unknown";
	}
	if (ip === null) {
		return "off";
	}
	const isRoot =
		options.root ??
		(typeof process.getuid === "function" && process.getuid() === 0);
	if (!isRoot) {
		return "unknown";
	}
	const run = options.run ?? defaultRun;
	try {
		const chain = await run(["iptables", "-w", "-t", "nat", "-S", SNAT_CHAIN]);
		if (chain.code !== 0 || !hasSnatRule(chain.stdout, ip)) {
			return "missing";
		}
		const postrouting = await run([
			"iptables",
			"-w",
			"-t",
			"nat",
			"-S",
			"POSTROUTING",
		]);
		return postrouting.code === 0 && hasSnatJump(postrouting.stdout)
			? "active"
			: "missing";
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
	/** v6 H1 SNAT check (default: not reported, for older wiring and tests). */
	snat?: () => Promise<SnatStatus>;
}

function sameHealth(a: AgentHealthEvent, b: AgentHealthEvent): boolean {
	return a.egress === b.egress && a.snat === b.snat && sameSftp(a.sftp, b.sftp);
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
	private snatStatus: SnatStatus = "unknown";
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

	/** The latest SNAT result (v6 H1). */
	get snat(): SnatStatus {
		return this.snatStatus;
	}

	/** The event describing the current state. */
	current(): AgentHealthEvent {
		return {
			egress: this.egressStatus,
			event: "health",
			sftp: this.options.sftp(),
			...(this.options.snat ? { snat: this.snatStatus } : {}),
		};
	}

	/**
	 * Re-check the egress (and SNAT) rules now; resolves to the egress
	 * status. Concurrent calls share one check.
	 */
	checkNow(): Promise<EgressStatus> {
		const { snat } = this.options;
		this.checking ??= Promise.all([
			this.options.egress().catch(() => "unknown" as const),
			snat ? snat().catch(() => "unknown" as const) : this.snatStatus,
		])
			.then(([egress, snatStatus]) => {
				this.egressStatus = egress;
				this.snatStatus = snatStatus;
				return egress;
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
			sameHealth(previous, next) &&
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
		if (previous && sameHealth(previous, next)) {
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
