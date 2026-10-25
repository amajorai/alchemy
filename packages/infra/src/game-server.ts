/**
 * Per-customer game server stack ("GameServer"), one Alchemy stage per game
 * server (`gs-<slug>`). Driven entirely by `GS_*` env (see
 * `GameServerStackEnvSchema` in `@alchemy/shared/api`) and run by the API
 * server's provisioner through `buildGameServerCommand` (./commands.ts).
 *
 * Always declared (survive hibernation):
 *   Firewall (v5 B4: the game's shared CustomerBase Firewall by id when
 *   GS_FIREWALL_ID is set, plus a per-server one only for extra ports/SFTP)
 *   · Volume (game data) · Floating IPv4 (stable address; v5 B2: only with
 *   the Static IP add-on, GS_STABLE_IP!=false)
 *   · DNS A record `<slug>.<GS_DNS_ZONE>` (when a zone is configured),
 *     `_minecraft._tcp` SRV records for Minecraft Java, and the vanity
 *     `<GS_HOSTNAME_LABEL>.<GS_DNS_ZONE>` records (v4 F5, ./game-network.ts)
 * Only while GS_RUNNING=true:
 *   Server (VM) · Agent Service (systemd unit)
 * FloatingIpAssignment "IpAssignment":
 *   running → the VM; hibernated + GS_WAKER_SERVER_ID → the location's waker
 *   VM (wake-on-connect, F1); hibernated without a waker → unassigned.
 *   One logical id in every mode, so wake/hibernate retarget it in place.
 *
 * See packages/infra/README.md for the full semantics.
 */

import AgentService, {
	AGENT_VOLUME_MOUNT_PATH,
	AgentDeployment,
	DEFAULT_STATE_DIR,
} from "@alchemy/agent/service";
import type { GameServerStackEnv } from "@alchemy/shared/api";
import { GameServerStackEnvSchema } from "@alchemy/shared/api";
import type { GameDefinition } from "@alchemy/shared/games";
import { GAMES } from "@alchemy/shared/games";
import type { Plan } from "@alchemy/shared/plans";
import { PLANS, planAvailableIn } from "@alchemy/shared/plans";
import { SFTP_PORT } from "@alchemy/shared/sftp";
import { RemovalPolicy, Stack } from "alchemy";
import {
	Firewall,
	type FirewallRule,
	FloatingIp,
	FloatingIpAssignment,
	providers,
	RecordSet,
	Server,
	type Service,
	Volume,
} from "alchemy/Hetzner";
import {
	map as mapOutput,
	type Output,
	all as outputAll,
} from "alchemy/Output";
import { RandomProvider } from "alchemy/Random";
import { Effect, Layer } from "effect";

import { buildAgentBundle } from "./agent-bundle";
import { gameServerUserData } from "./cloud-init";
import type { ResolvedZone } from "./dns";
import { lookupZone, normalizeDomain } from "./dns";
import type { DnsRecordValue, GameNetworkOptions } from "./game-network";
import {
	gameDnsRecords,
	ipv6HostAddress,
	NO_NETWORK_EXTRAS,
	platformHostname,
	readGameNetwork,
} from "./game-network";
import { hetznerList, labelSelector } from "./hetzner-api";
import type { HostKey } from "./host-keys";
import {
	declareHostKeySeed,
	firstBootUserData,
	hostKeyFor,
	hostKeyOutputs,
	hostPublicKeyOf,
} from "./host-keys";
import { serverTypeOverrideError } from "./server-types";
import { stateLayer } from "./state";

export const GAME_SERVER_STACK_NAME = "GameServer";
export const GAME_SERVER_IMAGE = "ubuntu-24.04";
export const LABEL_PREFIX = "alchemy-game-cloud";

const LABEL_VALUE_INVALID = /[^a-zA-Z0-9._-]/g;
const LABEL_VALUE_EDGES = /^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g;
const CIDR = /^[0-9a-fA-F:.]+\/\d{1,3}$/;
const ANY_IPV4 = "0.0.0.0/0";
const ANY_IPV6 = "::/0";

/**
 * Optional knobs that are NOT part of the shared contract (additive, all
 * optional, read from process.env next to the GS_* contract). GS_STABLE_IP,
 * GS_FIREWALL_ID, GS_SERVER_TYPE and GS_IMAGE are contract fields since v5
 * (`GameServerStackEnvSchema`); the per-server stack env value wins over a
 * platform-wide passthrough value (`buildGameServerCommand`).
 *
 * - GS_VOLUME_GB=<n>          Volume size floor (never shrink a Volume — a
 *                             smaller size would REPLACE it and lose data).
 * - GS_RETAIN_VOLUME=true     Keep the Volume (forget it) on destroy.
 * - GS_SSH_ALLOWED_CIDRS=a,b  Sources allowed on tcp/22 (default: anywhere;
 *                             set it to the control plane's IP).
 * - GS_DNS_ZONE_ID=<id>       Pin the Hetzner DNS zone id (skips lookup).
 * - GS_NETWORK_ONLY=true      Set by the provisioner for `scope: "network"`
 *                             jobs: the job must not touch the VM, so a
 *                             running stack whose Static IP setting differs
 *                             from the deployed one (Floating IP present or
 *                             not; it is part of the VM's userData, a change
 *                             replaces the VM live) fails at plan time
 *                             instead ({@link networkOnlyStableIpError}).
 *                             The same holds for the host key setting
 *                             ({@link networkOnlyHostKeysError}).
 */
export interface GameServerStackOptions {
	readonly dnsZoneId: string | undefined;
	/**
	 * v7 L5: `GS_HOST_KEYS=1` (set by the provisioner when the control plane
	 * has `INFRA_HOST_KEYS=1`): the VM gets a pinned SSH host key derived
	 * from the stage's persisted seed. Changing it replaces the VM.
	 */
	readonly hostKeys: boolean;
	/** VM image: `GS_IMAGE` (v5 H2 golden snapshot) or {@link GAME_SERVER_IMAGE}. */
	readonly image: string;
	/** `GS_NETWORK_ONLY=true`: a network job, which must never replace the VM. */
	readonly networkOnly: boolean;
	readonly retainVolume: boolean;
	/** v5 B3: VM type, `GS_SERVER_TYPE` (capacity fallback) or the plan's. */
	readonly serverType: string;
	/** v5 B4: the game's shared Firewall (`GS_FIREWALL_ID`); undefined = per-server Firewall. */
	readonly sharedFirewallId: number | undefined;
	readonly sshAllowedCidrs: string[];
	readonly stableIp: boolean;
	readonly volumeGbFloor: number;
}

export interface GameServerInputs {
	readonly env: GameServerStackEnv;
	readonly game: GameDefinition;
	/** Extra Firewall ports and SFTP (v4 F9/F13): never part of the VM's props. */
	readonly network: GameNetworkOptions;
	readonly options: GameServerStackOptions;
	readonly plan: Plan;
	/** Hetzner id of the location's waker VM (`GS_WAKER_SERVER_ID`), if any. */
	readonly wakerServerId: number | undefined;
}

/** Where the Floating IP points for a given mode. */
export type IpAssignmentTarget =
	| { readonly kind: "vm" }
	| { readonly kind: "waker"; readonly serverId: number }
	| { readonly kind: "none" };

/**
 * Floating IP target: the VM while running; the waker while hibernated
 * when one was passed; otherwise unassigned. Without a Floating IP
 * (GS_STABLE_IP=false) there is nothing to assign: the waker cannot
 * answer for an address that changes on every wake.
 */
export const ipAssignmentTarget = (input: {
	readonly running: boolean;
	readonly stableIp: boolean;
	readonly wakerServerId: number | undefined;
}): IpAssignmentTarget => {
	if (!input.stableIp) {
		return { kind: "none" };
	}
	if (input.running) {
		return { kind: "vm" };
	}
	return input.wakerServerId === undefined
		? { kind: "none" }
		: { kind: "waker", serverId: input.wakerServerId };
};

/** The FloatingIpAssignment `server` for a target (a `{ serverId }` stub for the waker). */
const assignmentServer = (
	target: IpAssignmentTarget,
	server: Server | undefined
): Server | { serverId: number } | undefined => {
	if (target.kind === "waker") {
		return { serverId: target.serverId };
	}
	return target.kind === "vm" ? server : undefined;
};

/** Data Volume size: the plan's, never below the floor (or Hetzner's 10 GB minimum). */
export const volumeSizeGb = (plan: Plan, volumeGbFloor: number): number =>
	Math.max(plan.volumeGb, volumeGbFloor, 10);

const LIST_SEPARATOR = /[,\n]/;

const splitList = (value: string | undefined): string[] =>
	(value ?? "")
		.split(LIST_SEPARATOR)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

/** Hetzner label values: <=63 chars, alphanumeric at both ends, `[a-z0-9._-]`. */
export const toLabelValue = (value: string): string =>
	value
		.replace(LABEL_VALUE_INVALID, "-")
		.slice(0, 63)
		.replace(LABEL_VALUE_EDGES, "");

/**
 * v5 B3: the VM type. `GS_SERVER_TYPE` (a capacity fallback wake) must be
 * a known type with at least the plan's memory; absent = the plan's type.
 */
const resolveServerType = (env: GameServerStackEnv, plan: Plan): string => {
	const serverType = env.GS_SERVER_TYPE ?? plan.hetznerServerType;
	if (serverType === plan.hetznerServerType) {
		return serverType;
	}
	const error = serverTypeOverrideError(serverType, plan);
	if (error) {
		throw new Error(`Invalid game server stack environment:\n  - ${error}`);
	}
	return serverType;
};

/** Parse + validate the stack inputs. Throws a readable error. */
export const readGameServerInputs = (
	source: NodeJS.ProcessEnv = process.env
): GameServerInputs => {
	const parsed = GameServerStackEnvSchema.safeParse(source);
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map(
				(issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`
			)
			.join("\n");
		throw new Error(`Invalid game server stack environment:\n${issues}`);
	}
	const env = parsed.data;
	const game = GAMES[env.GS_GAME_ID];
	const plan = PLANS[env.GS_PLAN_ID];
	if (!planAvailableIn(plan, env.GS_LOCATION)) {
		throw new Error(
			`Plan "${plan.id}" (${plan.hetznerServerType}) is not available in location "${env.GS_LOCATION}"`
		);
	}

	const volumeGbFloor = source.GS_VOLUME_GB ? Number(source.GS_VOLUME_GB) : 0;
	if (!Number.isInteger(volumeGbFloor) || volumeGbFloor < 0) {
		throw new Error(
			`GS_VOLUME_GB must be a positive integer (got "${source.GS_VOLUME_GB}")`
		);
	}
	const sshAllowedCidrs = splitList(source.GS_SSH_ALLOWED_CIDRS);
	for (const cidr of sshAllowedCidrs) {
		if (!CIDR.test(cidr)) {
			throw new Error(`GS_SSH_ALLOWED_CIDRS entry "${cidr}" is not a CIDR`);
		}
	}

	const serverType = resolveServerType(env, plan);

	const wakerServerId = env.GS_WAKER_SERVER_ID
		? Number(env.GS_WAKER_SERVER_ID)
		: undefined;
	if (
		wakerServerId !== undefined &&
		!(Number.isSafeInteger(wakerServerId) && wakerServerId > 0)
	) {
		throw new Error(
			`GS_WAKER_SERVER_ID must be a Hetzner server id (got "${env.GS_WAKER_SERVER_ID}")`
		);
	}

	let network: GameNetworkOptions;
	try {
		network = readGameNetwork(env);
	} catch (error) {
		throw new Error(
			`Invalid game server stack environment:\n  - ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error }
		);
	}

	return {
		env,
		game,
		network,
		options: {
			dnsZoneId: source.GS_DNS_ZONE_ID?.trim() || undefined,
			hostKeys: env.GS_HOST_KEYS === "1",
			image: env.GS_IMAGE ?? GAME_SERVER_IMAGE,
			networkOnly: source.GS_NETWORK_ONLY === "true",
			retainVolume: source.GS_RETAIN_VOLUME === "true",
			serverType,
			sharedFirewallId: env.GS_FIREWALL_ID
				? Number(env.GS_FIREWALL_ID)
				: undefined,
			sshAllowedCidrs:
				sshAllowedCidrs.length > 0 ? sshAllowedCidrs : [ANY_IPV4, ANY_IPV6],
			// v5 B2: per server (Static IP add-on; always "false" for trials).
			stableIp: env.GS_STABLE_IP !== "false",
			volumeGbFloor,
		},
		plan,
		wakerServerId,
	};
};

/** `protocol/port` keys of the game's public ports (what the shared Firewall opens). */
const gamePortKeys = (game: GameDefinition): Set<string> =>
	new Set(
		game.ports
			.filter((port) => port.public)
			.map((port) => `${port.protocol}/${port.port}`)
	);

/**
 * v5 B4: rules of the small per-server Firewall that sits next to the
 * game's shared one: only the extra ports (v4 F13) the shared Firewall
 * does not already open. SFTP (v4 F9) is open on every shared Firewall
 * (CustomerBase), so it never needs one. Empty = no per-server Firewall,
 * so Hetzner's account-wide limit of 50 Firewalls is only spent on
 * servers with extra ports.
 */
export const extrasFirewallRules = (
	game: GameDefinition,
	network: GameNetworkOptions
): FirewallRule[] => {
	const shared = gamePortKeys(game);
	shared.add(`tcp/${SFTP_PORT}`);
	return gameFirewallRules(game, [], network).filter(
		(rule) =>
			rule.protocol !== "icmp" &&
			rule.port !== "22" &&
			!shared.has(`${rule.protocol}/${rule.port}`)
	);
};

/**
 * Inbound rules: the game's public ports, the extra ports (v4 F13), SFTP
 * when enabled (v4 F9), ICMP, and SSH for deploys/operators.
 */
export const gameFirewallRules = (
	game: GameDefinition,
	sshAllowedCidrs: string[],
	network: GameNetworkOptions = NO_NETWORK_EXTRAS
): FirewallRule[] => {
	const anywhere = [ANY_IPV4, ANY_IPV6];
	const seen = new Set<string>();
	const rules: FirewallRule[] = [];
	for (const port of game.ports) {
		const key = `${port.protocol}/${port.port}`;
		if (!port.public || seen.has(key)) {
			continue;
		}
		seen.add(key);
		rules.push({
			description: `${game.shortName} ${port.name}`.slice(0, 255),
			direction: "in",
			port: String(port.port),
			protocol: port.protocol,
			sourceIps: anywhere,
		});
	}
	for (const extra of network.extraPorts) {
		const key = `${extra.protocol}/${extra.port}`;
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		rules.push({
			description: `extra port ${key}`,
			direction: "in",
			port: String(extra.port),
			protocol: extra.protocol,
			sourceIps: anywhere,
		});
	}
	if (network.sftpEnabled && !seen.has(`tcp/${SFTP_PORT}`)) {
		seen.add(`tcp/${SFTP_PORT}`);
		rules.push({
			description: "SFTP (agent, password auth via the control plane)",
			direction: "in",
			port: String(SFTP_PORT),
			protocol: "tcp",
			sourceIps: anywhere,
		});
	}
	rules.push({
		description: "ICMP (ping, PMTU)",
		direction: "in",
		protocol: "icmp",
		sourceIps: anywhere,
	});
	// Alchemy deploys and updates the agent unit over SSH (root + the
	// Server's Alchemy-managed deploy key), so tcp/22 must be reachable from
	// the control plane whether or not operator keys (GS_SSH_KEYS) are set.
	// Password auth is disabled; restrict sources with GS_SSH_ALLOWED_CIDRS.
	rules.push({
		description: "SSH (alchemy deploys, operator break-glass)",
		direction: "in",
		port: "22",
		protocol: "tcp",
		sourceIps: sshAllowedCidrs,
	});
	return rules;
};

/** Hetzner labels of every resource of a game server stage. */
export const gameServerLabels = (
	inputs: Pick<GameServerInputs, "env" | "game" | "plan">
): Record<string, string> => ({
	[`${LABEL_PREFIX}/game`]: toLabelValue(inputs.game.id),
	[`${LABEL_PREFIX}/plan`]: toLabelValue(inputs.plan.id),
	[`${LABEL_PREFIX}/server-id`]: toLabelValue(inputs.env.GS_SERVER_ID),
	[`${LABEL_PREFIX}/slug`]: toLabelValue(inputs.env.GS_SLUG),
});

/**
 * Everything the VM's props are derived from (besides the Floating IP and
 * Firewall references, whose ids are stable). A change here replaces or
 * updates the Server; network-only knobs (`GS_EXTRA_PORTS`,
 * `GS_SFTP_ENABLED`, `GS_HOSTNAME_LABEL`) must never reach it.
 */
export const gameServerVmProps = (inputs: GameServerInputs) => {
	const { env } = inputs;
	return {
		host: {
			allowSmtp: env.GS_ALLOW_SMTP === "1",
			authorizedKeys: splitList(env.GS_SSH_KEYS),
			image: inputs.game.image,
			usernsRemap: env.GS_USERNS_REMAP === "1",
		},
		image: inputs.options.image,
		labels: gameServerLabels(inputs),
		location: env.GS_LOCATION,
		serverType: inputs.options.serverType,
	};
};

/** Logical id of the game VM (also the input of its host key derivation). */
export const GAME_VM_ID = "Vm";
/** Comment of the game VM's host key (`ssh-ed25519 <base64> <comment>`). */
export const GAME_HOST_KEY_COMMENT = "alchemy-game";

/**
 * The VM's first-boot user data: the host options of
 * {@link gameServerVmProps} plus, with a Static IP, the Floating IPv4
 * (configured on the interface and, v6 H1, the SNAT source of game
 * egress). With a host key (v7 L5, `GS_HOST_KEYS=1`) the script is wrapped
 * in the `#cloud-config` that installs it; without one the bytes are
 * exactly the v6 script. The M11 boot contract test renders exactly this.
 */
export const gameServerVmUserData = (
	host: ReturnType<typeof gameServerVmProps>["host"],
	floatingIpv4: string | undefined,
	hostKey?: HostKey
): string =>
	firstBootUserData(
		gameServerUserData(
			floatingIpv4 === undefined ? host : { ...host, floatingIpv4 }
		),
		hostKey
	);

/**
 * `GS_NETWORK_ONLY` backstop: a network job of a running server whose
 * declared Static IP setting (`stableIp`) differs from the deployed stack
 * (a Floating IP labelled with this server exists or not) would change the
 * VM's userData and replace it live, detaching the world Volume from a
 * running game. Returns the error message, or null when the job is safe.
 */
export const networkOnlyStableIpError = (input: {
	readonly declared: boolean;
	readonly deployed: boolean;
	readonly networkOnly: boolean;
	readonly running: boolean;
}): string | null => {
	if (!(input.networkOnly && input.running)) {
		return null;
	}
	if (input.declared === input.deployed) {
		return null;
	}
	return `GS_NETWORK_ONLY: GS_STABLE_IP=${input.declared} but the running server ${input.deployed ? "has" : "has no"} Floating IP; a network job must not replace the VM. Apply the Static IP change with a hibernate + wake (or the next restart).`;
};

const lookupDeployedFloatingIp = (serverId: string) =>
	Effect.tryPromise({
		catch: (cause) =>
			new Error(
				`GS_NETWORK_ONLY: looking up the server's Floating IP failed: ${cause instanceof Error ? cause.message : String(cause)}`
			),
		try: async () => {
			const token = process.env.HCLOUD_TOKEN?.trim();
			if (!token) {
				throw new Error("HCLOUD_TOKEN is not set");
			}
			const ips = await hetznerList<unknown>(
				"/floating_ips",
				"floating_ips",
				{ token },
				{
					label_selector: labelSelector({
						[`${LABEL_PREFIX}/server-id`]: toLabelValue(serverId),
					}),
				}
			);
			return ips.length > 0;
		},
	}).pipe(Effect.orDie);

/**
 * v7 L5: label of a game VM deployed with a pinned host key
 * (`GS_HOST_KEYS=1`). It records the VM's host key mode on Hetzner, so a
 * network job can tell whether its declared mode matches the running VM
 * ({@link networkOnlyHostKeysError}).
 */
export const HOST_KEYS_LABEL = `${LABEL_PREFIX}/host-keys`;

/** The game VM's labels: the stage labels plus {@link HOST_KEYS_LABEL} with host keys on. */
export const gameServerVmLabels = (
	labels: Record<string, string>,
	hostKeys: boolean
): Record<string, string> =>
	hostKeys ? { ...labels, [HOST_KEYS_LABEL]: "1" } : labels;

/**
 * `GS_NETWORK_ONLY` backstop: a network job of a running server whose
 * declared host key setting (`GS_HOST_KEYS`) differs from the running VM's
 * ({@link HOST_KEYS_LABEL} present or not) would change the VM's userData
 * (the `#cloud-config` wrapper) and replace it live. `deployed` is null
 * when no VM of this server is found (nothing to protect). Returns the
 * error message, or null when the job is safe.
 */
export const networkOnlyHostKeysError = (input: {
	readonly declared: boolean;
	readonly deployed: boolean | null;
	readonly networkOnly: boolean;
	readonly running: boolean;
}): string | null => {
	if (!(input.networkOnly && input.running) || input.deployed === null) {
		return null;
	}
	if (input.declared === input.deployed) {
		return null;
	}
	return `GS_NETWORK_ONLY: GS_HOST_KEYS=${input.declared ? "1" : "0"} but the running VM was deployed ${input.deployed ? "with" : "without"} a pinned host key; a network job must not replace the VM. Apply the host key change with a hibernate + wake (or the next restart or redeploy).`;
};

/** Whether the server's running VM carries {@link HOST_KEYS_LABEL}; null when there is no VM. */
const lookupDeployedHostKeys = (serverId: string) =>
	Effect.tryPromise({
		catch: (cause) =>
			new Error(
				`GS_NETWORK_ONLY: looking up the server's VM failed: ${cause instanceof Error ? cause.message : String(cause)}`
			),
		try: async () => {
			const token = process.env.HCLOUD_TOKEN?.trim();
			if (!token) {
				throw new Error("HCLOUD_TOKEN is not set");
			}
			const servers = await hetznerList<{ labels?: Record<string, string> }>(
				"/servers",
				"servers",
				{ token },
				{
					label_selector: labelSelector({
						[`${LABEL_PREFIX}/server-id`]: toLabelValue(serverId),
					}),
				}
			);
			if (servers.length === 0) {
				return null;
			}
			return servers.some((vm) => vm.labels?.[HOST_KEYS_LABEL] === "1");
		},
	}).pipe(Effect.orDie);

/**
 * Fail a network job that would replace the running VM (see
 * {@link networkOnlyStableIpError} and {@link networkOnlyHostKeysError}).
 */
const assertNetworkOnlyKeepsVm = (inputs: GameServerInputs) =>
	Effect.gen(function* () {
		const running = inputs.env.GS_RUNNING === "true";
		if (!(inputs.options.networkOnly && running)) {
			return;
		}
		const deployed = yield* lookupDeployedFloatingIp(inputs.env.GS_SERVER_ID);
		const error =
			networkOnlyStableIpError({
				declared: inputs.options.stableIp,
				deployed,
				networkOnly: true,
				running,
			}) ??
			networkOnlyHostKeysError({
				declared: inputs.options.hostKeys,
				deployed: yield* lookupDeployedHostKeys(inputs.env.GS_SERVER_ID),
				networkOnly: true,
				running,
			});
		if (error) {
			return yield* Effect.die(new Error(error));
		}
	});

/**
 * Env of the agent unit (`/opt/<unit>/env`). A change restarts the agent,
 * so network-only knobs must never reach it.
 */
export const agentUnitEnv = (
	env: GameServerStackEnv
): Record<string, string> => ({
	AGENT_BACKUP_DIR: `${AGENT_VOLUME_MOUNT_PATH}/backups`,
	AGENT_CONTROL_PLANE_URL: env.GS_CONTROL_PLANE_URL,
	AGENT_DATA_DIR: `${AGENT_VOLUME_MOUNT_PATH}/data`,
	AGENT_LOG_LEVEL: "info",
	// v3 H5: refuse digest-less images and never fall back to a
	// cached mutable tag. Every catalog image is digest-pinned.
	AGENT_REQUIRE_IMAGE_DIGEST: "true",
	AGENT_RUNTIME: "docker",
	AGENT_SERVER_ID: env.GS_SERVER_ID,
	// Per-VM state on the root disk; the launcher mirrors the files that
	// must survive VM replacement (the SFTP host key) to the Volume.
	AGENT_STATE_DIR: DEFAULT_STATE_DIR,
	AGENT_TOKEN: env.GS_AGENT_TOKEN,
});

/**
 * The stage's own Firewall: every rule (pre-v5), or with a shared game
 * Firewall only the extras (null when there are none). The logical id
 * stays "Firewall" in both modes, so migrating a server with extras is an
 * in-place rule update and one without extras deletes its old Firewall
 * (orphan delete, after the Server switched to the shared one).
 */
const perServerFirewall = (
	inputs: GameServerInputs,
	labels: Record<string, string>
): { labels: Record<string, string>; rules: FirewallRule[] } | null => {
	if (inputs.options.sharedFirewallId === undefined) {
		return {
			labels,
			rules: gameFirewallRules(
				inputs.game,
				inputs.options.sshAllowedCidrs,
				inputs.network
			),
		};
	}
	const rules = extrasFirewallRules(inputs.game, inputs.network);
	return rules.length > 0 ? { labels, rules } : null;
};

/**
 * Props of every resource the stage declares, except the DNS records
 * (./game-network.ts `gameDnsRecords`, they need the resolved zone) and
 * values only known after deploy (IPs, ids). The program declares exactly
 * these, so comparing two plans shows what a deploy would change.
 */
export const gameServerPlan = (inputs: GameServerInputs) => {
	const running = inputs.env.GS_RUNNING === "true";
	const labels = gameServerLabels(inputs);
	const { options } = inputs;
	return {
		agentEnv: running ? agentUnitEnv(inputs.env) : null,
		firewall: perServerFirewall(inputs, labels),
		floatingIp: options.stableIp
			? {
					description: `${inputs.game.shortName} server ${inputs.env.GS_SLUG}`,
					homeLocation: inputs.env.GS_LOCATION,
					labels,
					type: "ipv4" as const,
				}
			: null,
		/** v7 L5: the stage declares its host key seed and pins the VM's key. */
		hostKeys: options.hostKeys,
		ipAssignment: ipAssignmentTarget({
			running,
			stableIp: options.stableIp,
			wakerServerId: inputs.wakerServerId,
		}),
		/** v5 B4: the game's shared Firewall the VM references by id; null = per-server only. */
		sharedFirewall:
			options.sharedFirewallId === undefined
				? null
				: { id: options.sharedFirewallId },
		vm: running ? gameServerVmProps(inputs) : null,
		volume: {
			labels,
			retain: options.retainVolume,
			size: volumeSizeGb(inputs.plan, options.volumeGbFloor),
		},
	};
};

/**
 * The stage's RecordSets (./game-network.ts `gameDnsRecords`): A/SRV for
 * the slug and, with a vanity label, A/AAAA/SRV for the label.
 */
const declareDns = Effect.fn(function* (input: {
	readonly domain: string;
	readonly game: GameDefinition;
	readonly label: string | undefined;
	readonly labels: Record<string, string>;
	readonly publicIpv4: Output<string>;
	readonly server: Server | undefined;
	readonly slug: string;
	readonly zoneIdOverride: string | undefined;
}) {
	const zone: ResolvedZone = yield* lookupZone(input.domain, {
		zoneIdOverride: input.zoneIdOverride,
	});
	const ipv6 = input.server?.ipv6 as unknown as Output<string | undefined>;
	const recordValue = (value: DnsRecordValue): string => {
		if (value.kind === "literal") {
			return value.value;
		}
		if (value.kind === "ipv4") {
			return input.publicIpv4 as unknown as string;
		}
		// Hetzner gives every VM an IPv6 /64 (IPv6 is never disabled here).
		return mapOutput(ipv6, (prefix) => {
			if (!prefix) {
				throw new Error(`Server of ${input.slug} has no IPv6 network`);
			}
			return ipv6HostAddress(prefix);
		}) as unknown as string;
	};
	const records = gameDnsRecords({
		domain: input.domain,
		game: input.game,
		label: input.label,
		running: input.server !== undefined,
		slug: input.slug,
		zone,
	});
	for (const record of records) {
		yield* RecordSet(record.id, {
			labels: input.labels,
			name: record.name,
			records: [{ value: recordValue(record.value) }],
			ttl: record.ttl,
			type: record.type,
			zone: { zoneId: zone.zoneId },
		});
	}
});

/** The stage outputs (`GAME_SERVER_OUTPUT_KEYS` in ./commands.ts). */
const stageOutputs = ({
	volumeSize,
	...input
}: {
	readonly agent: Service | undefined;
	readonly firewall: Firewall | undefined;
	readonly floatingIp: FloatingIp | undefined;
	readonly hostKey: Output<HostKey> | undefined;
	readonly hostname: string | null;
	readonly publicIpv4: Output<string> | undefined;
	readonly running: boolean;
	readonly server: Server | undefined;
	readonly sharedFirewall: { readonly id: number } | null;
	readonly target: IpAssignmentTarget;
	readonly volume: Volume;
	readonly volumeSize: number;
}) => ({
	/** Host players connect to: the DNS name (vanity label first) when configured, else the IPv4. */
	address: input.hostname ?? input.publicIpv4 ?? null,
	/** v5 B4: the per-server extras Firewall next to a shared one; null otherwise. */
	extrasFirewallId: input.sharedFirewall ? (input.firewall?.id ?? null) : null,
	/** The shared game Firewall (v5 B4), else the per-server one. */
	firewallId: input.sharedFirewall?.id ?? input.firewall?.id ?? null,
	floatingIpId: input.floatingIp?.id ?? null,
	/**
	 * v7 L5: `hostKeyFingerprint` (`SHA256:…`) and `hostKeyPublic` of the
	 * VM's pinned host key (stable across wakes); null without GS_HOST_KEYS.
	 */
	...hostKeyOutputs(input.hostKey),
	/** `<GS_HOSTNAME_LABEL|slug>.<GS_DNS_ZONE>`, or null without a zone. */
	hostname: input.hostname,
	/** Stable floating IPv4 (or the VM's IPv4 without a floating IP); null when hibernated without one. */
	ipv4: input.publicIpv4 ?? null,
	/** The VM's IPv6 /64 network; changes on every wake; null when hibernated. */
	ipv6: input.server?.ipv6 ?? null,
	running: input.running,
	serverId: input.server?.id ?? null,
	unitName: input.agent?.unitName ?? null,
	/** Data Volume size (GB); only ever grows. */
	volumeGb: volumeSize,
	volumeId: input.volume.id,
	/** Waker VM the Floating IP points at while hibernated; null otherwise. */
	wakerServerId: input.target.kind === "waker" ? input.target.serverId : null,
});

/**
 * The Server's `userData`: a plain string when it depends on nothing
 * deploy-time, else an Output over the Floating IP and/or the host key.
 */
const vmUserData = (
	host: ReturnType<typeof gameServerVmProps>["host"],
	floatingIp: FloatingIp | undefined,
	hostKey: Output<HostKey> | undefined
): string | Output<string> => {
	const ip = floatingIp?.ip as unknown as Output<string> | undefined;
	if (ip && hostKey) {
		return mapOutput(
			outputAll(ip, hostKey) as unknown as Output<[string, HostKey]>,
			([address, key]) => gameServerVmUserData(host, address, key)
		) as unknown as Output<string>;
	}
	if (ip) {
		return mapOutput(ip, (address) =>
			gameServerVmUserData(host, address)
		) as unknown as Output<string>;
	}
	if (hostKey) {
		return mapOutput(hostKey, (key) =>
			gameServerVmUserData(host, undefined, key)
		) as unknown as Output<string>;
	}
	return gameServerVmUserData(host, undefined);
};

const gameServerProgram = Effect.gen(function* () {
	const inputs = yield* Effect.sync(() => readGameServerInputs());
	yield* assertNetworkOnlyKeepsVm(inputs);
	const { env, game, options, wakerServerId } = inputs;
	const stagePlan = gameServerPlan(inputs);
	const running = env.GS_RUNNING === "true";
	const slug = env.GS_SLUG;
	const labels = gameServerLabels(inputs);

	// ---- always-present resources (survive hibernation) -------------------

	// v5 B4: with GS_FIREWALL_ID only the extras (if any) get a per-server
	// Firewall; the game's shared one is referenced by id below.
	const firewall = stagePlan.firewall
		? yield* Firewall("Firewall", stagePlan.firewall)
		: undefined;
	const serverFirewalls = [
		...(stagePlan.sharedFirewall ? [stagePlan.sharedFirewall] : []),
		...(firewall ? [firewall] : []),
	];

	// Operator keys (GS_SSH_KEYS) are written to root's authorized_keys by
	// cloud-init, NOT declared as Hetzner SshKey resources: Hetzner keys are
	// unique per fingerprint per project, so every stage after the first
	// would find another stage's key and fail with OwnedBySomeoneElse.
	const volumeSize = stagePlan.volume.size;

	const floatingIp = stagePlan.floatingIp
		? yield* FloatingIp("Ip", stagePlan.floatingIp)
		: undefined;

	// v7 L5: the seed is declared whether or not the VM runs (a hibernate
	// never drops it, every wake gets the same host key) and whether or not
	// host keys are on. With the seed already in state, turning GS_HOST_KEYS
	// on resolves the wrapped userData at plan time, so the running VM is
	// replaced (it never just updates and keeps cloud-init's random keys).
	// An unused seed changes nothing the VM sees.
	const hostKeySeed = yield* declareHostKeySeed;
	const hostKey = stagePlan.hostKeys
		? hostKeyFor(hostKeySeed, GAME_VM_ID, GAME_HOST_KEY_COMMENT)
		: undefined;

	// ---- VM + agent (only while running) -----------------------------------

	let server: Server | undefined;
	let agent: Service | undefined;
	const { vm } = stagePlan;
	if (vm) {
		// Host hardening knobs (v3 H2/H4) from the stack env contract.
		const hostOptions = vm.host;
		const userData = vmUserData(hostOptions, floatingIp, hostKey);

		// No `volumes` here: a userData/serverType change replaces the Server
		// create-first, and Hetzner refuses to attach a Volume that is still
		// attached to the old VM. The Volume (below) and the agent's
		// MountVolume binding own the attachment instead.
		server = yield* Server(GAME_VM_ID, {
			firewalls: serverFirewalls,
			image: vm.image,
			labels: gameServerVmLabels(labels, stagePlan.hostKeys),
			location: vm.location,
			serverType: vm.serverType,
			userData: userData as unknown as string,
		});
	}

	// The Volume always declares the attachment it should have: the running
	// VM, or none while hibernated. Without `server`, any Volume update while
	// running (resize, label change, --force, adoption) would detach the
	// block device from under the mounted filesystem. Hetzner rejects
	// `location` together with `server` on create (the Volume then lives in
	// the Server's location); omitting it never triggers a replacement.
	const volume = yield* Volume("Data", {
		format: "ext4",
		labels: stagePlan.volume.labels,
		size: volumeSize,
		...(server ? { automount: false, server } : { location: env.GS_LOCATION }),
	}).pipe(RemovalPolicy.retain(stagePlan.volume.retain));

	// ---- Floating IP target ----------------------------------------------------
	//
	// Same logical id in every mode: hibernate (VM -> waker) and wake
	// (waker -> new VM) are in-place updates (Alchemy unassigns, then
	// assigns), never a delete + create. The waker is referenced with a
	// plain `{ serverId }` stub: game-server stages are separate CLI runs,
	// and the provisioner already knows the id (it must be the waker of
	// this server's location — a Floating IP can only be assigned within its
	// network zone).
	const target = ipAssignmentTarget({
		running: server !== undefined,
		stableIp: floatingIp !== undefined,
		wakerServerId,
	});
	const assignTo = assignmentServer(target, server);
	if (floatingIp && assignTo) {
		yield* FloatingIpAssignment("IpAssignment", {
			floatingIp,
			server: assignTo,
		});
	}

	// The agent bundle is only built (or taken from the bundle cache) while
	// running: a hibernate deploy (GS_RUNNING=false) has no agent unit.
	if (server) {
		const bundleDir = yield* buildAgentBundle;
		agent = yield* AgentService.pipe(
			Effect.provideService(AgentDeployment, {
				bundleDir,
				env: agentUnitEnv(env),
				...hostPublicKeyOf(hostKey),
				server,
				volume,
			})
		);
	}

	// ---- DNS ------------------------------------------------------------------

	const dnsDomain = env.GS_DNS_ZONE
		? normalizeDomain(env.GS_DNS_ZONE)
		: undefined;
	const label = env.GS_HOSTNAME_LABEL;
	const hostname = dnsDomain ? platformHostname(dnsDomain, slug, label) : null;
	const publicIpv4: Output<string> | undefined = floatingIp
		? (floatingIp.ip as unknown as Output<string>)
		: (server?.ipv4 as unknown as Output<string> | undefined);

	if (dnsDomain && publicIpv4) {
		yield* declareDns({
			domain: dnsDomain,
			game,
			label,
			labels,
			publicIpv4,
			server,
			slug,
			zoneIdOverride: options.dnsZoneId,
		});
	}

	return stageOutputs({
		agent,
		firewall,
		floatingIp,
		hostKey,
		hostname,
		publicIpv4,
		running,
		server,
		sharedFirewall: stagePlan.sharedFirewall,
		target,
		volume,
		volumeSize,
	});
});

export default Stack(
	GAME_SERVER_STACK_NAME,
	{
		// RandomProvider: the v7 L5 host key seed (`Random("HostKeySeed")`).
		providers: Layer.mergeAll(providers(), RandomProvider()),
		state: stateLayer(),
	},
	gameServerProgram
);
