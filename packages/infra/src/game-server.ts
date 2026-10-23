/**
 * Per-customer game server stack ("GameServer"), one Alchemy stage per game
 * server (`gs-<slug>`). Driven entirely by `GS_*` env (see
 * `GameServerStackEnvSchema` in `@alchemy/shared/api`) and run by the API
 * server's provisioner through `buildGameServerCommand` (./commands.ts).
 *
 * Always declared (survive hibernation):
 *   Firewall · Volume (game data) · Floating IPv4 (stable address)
 *   · DNS A record `<slug>.<GS_DNS_ZONE>` (when a zone is configured)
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
} from "@alchemy/agent/service";
import type { GameServerStackEnv } from "@alchemy/shared/api";
import { GameServerStackEnvSchema } from "@alchemy/shared/api";
import type { GameDefinition } from "@alchemy/shared/games";
import { GAMES } from "@alchemy/shared/games";
import type { Plan } from "@alchemy/shared/plans";
import { PLANS, planAvailableIn } from "@alchemy/shared/plans";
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
import { map as mapOutput, type Output } from "alchemy/Output";
import { Effect } from "effect";

import { buildAgentBundle } from "./agent-bundle";
import { gameServerUserData } from "./cloud-init";
import type { ResolvedZone } from "./dns";
import { lookupZone, normalizeDomain, recordName } from "./dns";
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
 * optional, read from process.env next to the GS_* contract):
 *
 * - GS_STABLE_IP=false        Skip the Floating IP (cheaper; the public IPv4
 *                             then changes on every wake — use with DNS).
 * - GS_VOLUME_GB=<n>          Volume size floor (never shrink a Volume — a
 *                             smaller size would REPLACE it and lose data).
 * - GS_RETAIN_VOLUME=true     Keep the Volume (forget it) on destroy.
 * - GS_SSH_ALLOWED_CIDRS=a,b  Sources allowed on tcp/22 (default: anywhere;
 *                             set it to the control plane's IP).
 * - GS_DNS_ZONE_ID=<id>       Pin the Hetzner DNS zone id (skips lookup).
 */
export interface GameServerStackOptions {
	readonly dnsZoneId: string | undefined;
	readonly retainVolume: boolean;
	readonly sshAllowedCidrs: string[];
	readonly stableIp: boolean;
	readonly volumeGbFloor: number;
}

export interface GameServerInputs {
	readonly env: GameServerStackEnv;
	readonly game: GameDefinition;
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

	return {
		env,
		game,
		options: {
			dnsZoneId: source.GS_DNS_ZONE_ID?.trim() || undefined,
			retainVolume: source.GS_RETAIN_VOLUME === "true",
			sshAllowedCidrs:
				sshAllowedCidrs.length > 0 ? sshAllowedCidrs : [ANY_IPV4, ANY_IPV6],
			stableIp: source.GS_STABLE_IP !== "false",
			volumeGbFloor,
		},
		plan,
		wakerServerId,
	};
};

/** Inbound rules: the game's public ports, ICMP, and SSH for deploys/operators. */
export const gameFirewallRules = (
	game: GameDefinition,
	sshAllowedCidrs: string[]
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

const gameServerProgram = Effect.gen(function* () {
	const { env, game, options, plan, wakerServerId } = yield* Effect.sync(() =>
		readGameServerInputs()
	);
	const running = env.GS_RUNNING === "true";
	const location = env.GS_LOCATION;
	const slug = env.GS_SLUG;
	const labels = {
		[`${LABEL_PREFIX}/game`]: toLabelValue(game.id),
		[`${LABEL_PREFIX}/plan`]: toLabelValue(plan.id),
		[`${LABEL_PREFIX}/server-id`]: toLabelValue(env.GS_SERVER_ID),
		[`${LABEL_PREFIX}/slug`]: toLabelValue(slug),
	};

	// ---- always-present resources (survive hibernation) -------------------

	const firewall = yield* Firewall("Firewall", {
		labels,
		rules: gameFirewallRules(game, options.sshAllowedCidrs),
	});

	// Operator keys (GS_SSH_KEYS) are written to root's authorized_keys by
	// cloud-init, NOT declared as Hetzner SshKey resources: Hetzner keys are
	// unique per fingerprint per project, so every stage after the first
	// would find another stage's key and fail with OwnedBySomeoneElse.
	const authorizedKeys = splitList(env.GS_SSH_KEYS);
	const volumeSize = volumeSizeGb(plan, options.volumeGbFloor);

	const floatingIp = options.stableIp
		? yield* FloatingIp("Ip", {
				description: `${game.shortName} server ${slug}`,
				homeLocation: location,
				labels,
				type: "ipv4",
			})
		: undefined;

	// ---- VM + agent (only while running) -----------------------------------

	let server: Server | undefined;
	let agent: Service | undefined;
	if (running) {
		// Host hardening knobs (v3 H2/H4) from the stack env contract.
		const hostOptions = {
			allowSmtp: env.GS_ALLOW_SMTP === "1",
			authorizedKeys,
			image: game.image,
			usernsRemap: env.GS_USERNS_REMAP === "1",
		};
		const userData = floatingIp
			? mapOutput(floatingIp.ip as unknown as Output<string>, (ip) =>
					gameServerUserData({ ...hostOptions, floatingIpv4: ip })
				)
			: gameServerUserData(hostOptions);

		// No `volumes` here: a userData/serverType change replaces the Server
		// create-first, and Hetzner refuses to attach a Volume that is still
		// attached to the old VM. The Volume (below) and the agent's
		// MountVolume binding own the attachment instead.
		server = yield* Server("Vm", {
			firewalls: [firewall],
			image: GAME_SERVER_IMAGE,
			labels,
			location,
			serverType: plan.hetznerServerType,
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
		labels,
		size: volumeSize,
		...(server ? { automount: false, server } : { location }),
	}).pipe(RemovalPolicy.retain(options.retainVolume));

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
				env: {
					AGENT_BACKUP_DIR: `${AGENT_VOLUME_MOUNT_PATH}/backups`,
					AGENT_CONTROL_PLANE_URL: env.GS_CONTROL_PLANE_URL,
					AGENT_DATA_DIR: `${AGENT_VOLUME_MOUNT_PATH}/data`,
					AGENT_LOG_LEVEL: "info",
					// v3 H5: refuse digest-less images and never fall back to a
					// cached mutable tag. Every catalog image is digest-pinned.
					AGENT_REQUIRE_IMAGE_DIGEST: "true",
					AGENT_RUNTIME: "docker",
					AGENT_SERVER_ID: env.GS_SERVER_ID,
					AGENT_STATE_DIR: "/var/lib/alchemy-agent",
					AGENT_TOKEN: env.GS_AGENT_TOKEN,
				},
				server,
				volume,
			})
		);
	}

	// ---- DNS ------------------------------------------------------------------

	const dnsDomain = env.GS_DNS_ZONE
		? normalizeDomain(env.GS_DNS_ZONE)
		: undefined;
	const hostname = dnsDomain ? `${slug}.${dnsDomain}` : null;
	const publicIpv4: Output<string> | undefined = floatingIp
		? (floatingIp.ip as unknown as Output<string>)
		: (server?.ipv4 as unknown as Output<string> | undefined);

	if (dnsDomain && publicIpv4) {
		const zone: ResolvedZone = yield* lookupZone(dnsDomain, {
			zoneIdOverride: options.dnsZoneId,
		});
		yield* RecordSet("Dns", {
			labels,
			name: recordName(slug, zone),
			records: [{ value: publicIpv4 as unknown as string }],
			ttl: 60,
			type: "A",
			zone: { zoneId: zone.zoneId },
		});
	}

	return {
		/** Host players connect to: the DNS name when configured, else the IPv4. */
		address: hostname ?? publicIpv4 ?? null,
		firewallId: firewall.id,
		floatingIpId: floatingIp?.id ?? null,
		hostname,
		/** Stable floating IPv4 (or the VM's IPv4 without a floating IP); null when hibernated without one. */
		ipv4: publicIpv4 ?? null,
		/** The VM's IPv6 /64 network; changes on every wake; null when hibernated. */
		ipv6: server?.ipv6 ?? null,
		running,
		serverId: server?.id ?? null,
		unitName: agent?.unitName ?? null,
		/** Data Volume size (GB); only ever grows. */
		volumeGb: volumeSize,
		volumeId: volume.id,
		/** Waker VM the Floating IP points at while hibernated; null otherwise. */
		wakerServerId: target.kind === "waker" ? target.serverId : null,
	};
});

export default Stack(
	GAME_SERVER_STACK_NAME,
	{
		providers: providers(),
		state: stateLayer(),
	},
	gameServerProgram
);
