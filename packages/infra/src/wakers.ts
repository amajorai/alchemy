/**
 * Wake-on-connect waker VMs (F1, v5 H5): inputs, type planning and the
 * resources of one waker. Declared by the CustomerBase stack
 * (./customer-base.ts) whenever the customer VMs live in their own Hetzner
 * project, because a Floating IP can only be assigned to a server "within
 * the same network zone and project" (Hetzner docs): the game-server
 * stages hibernate by pointing their Floating IP (customer project) at the
 * waker, so the waker must live in the customer project too. The Platform
 * stack (./platform.ts) only declares them while the platform and the
 * customer VMs share one project ({@link platformOwnsWakers}).
 *
 * Per waker location:
 *   Hetzner.Firewall "WakerFirewall-<loc>" (every catalog game port, ICMP, 22 tcp)
 *   Hetzner.Server   "Waker-<loc>"         (an existing waker keeps its type;
 *                                           a new one gets the first in-stock
 *                                           candidate of WAKER_SERVER_TYPE_CANDIDATES)
 *   WakerService     "WakerService-<loc>"  (apps/waker, systemd unit)
 *
 * Sharding: Hetzner routes at most 20 Floating IPs to one server, so a
 * zone can run several wakers, one per location of the zone
 * (`PLATFORM_WAKER_LOCATIONS=eu-central:2` = nbg1 + fsn1, or list the
 * locations). The control plane spreads hibernated servers over the live
 * wakers of the zone.
 */
import type { HetznerServerTypesResponse } from "@alchemy/shared/availability";
import { HetznerServerTypesResponseSchema } from "@alchemy/shared/availability";
import type { LocationId, NetworkZone } from "@alchemy/shared/plans";
import {
	EU_LOCATIONS,
	LOCATION_LIST,
	LocationIdSchema,
	NetworkZoneSchema,
} from "@alchemy/shared/plans";
import { wakerListenPorts } from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import {
	WakerDeployment,
	wakerServiceFor,
	wakerServiceId,
} from "@alchemy/waker/service";
import {
	Firewall,
	type FirewallRule,
	Server,
	type SshKey,
} from "alchemy/Hetzner";
import type { Output } from "alchemy/Output";
import { map as mapOutput } from "alchemy/Output";
import { Effect, type Redacted } from "effect";

import { wakerUserData } from "./cloud-init";
import type { HetznerClientOptions } from "./hetzner-api";
import { hetznerGet, hetznerList, labelSelector } from "./hetzner-api";
import {
	firstBootUserData,
	hostKeyFor,
	hostKeyOutputs,
	hostPublicKeyOf,
} from "./host-keys";
import {
	pickServerType,
	WAKER_SERVER_TYPE_CANDIDATES,
	ZONE_WAKER_LOCATION,
} from "./server-types";
import { buildWakerBundle } from "./waker-bundle";

const LIST_SEPARATOR = /[,\n]/;
const ANYWHERE = ["0.0.0.0/0", "::/0"];
const ZONE_COUNT = /^([a-z-]+):(\d+)$/;

/** Waker server type where none is configured: cost-optimized CX in the EU, CPX elsewhere. */
export const DEFAULT_WAKER_SERVER_TYPE_EU = "cx23";
export const DEFAULT_WAKER_SERVER_TYPE_OTHER = "cpx11";
const MIN_WAKER_TOKEN_LENGTH = 32;
const SERVER_TYPE = /^[a-z0-9-]{2,32}$/;

export interface WakerNodeInputs {
	readonly location: LocationId;
	readonly serverType: string;
}

export interface WakerInputs {
	/** One waker VM per location, in the order given. Empty = wake-on-connect off. */
	readonly nodes: WakerNodeInputs[];
	/** Shared secret (WAKER_TOKEN); set whenever `nodes` is not empty. */
	readonly token: string | undefined;
}

const splitList = (value: string | undefined): string[] =>
	(value ?? "")
		.split(LIST_SEPARATOR)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

const optional = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
	env[name]?.trim() || undefined;

const defaultWakerServerType = (location: LocationId): string =>
	(EU_LOCATIONS as readonly LocationId[]).includes(location)
		? DEFAULT_WAKER_SERVER_TYPE_EU
		: DEFAULT_WAKER_SERVER_TYPE_OTHER;

/**
 * `PLATFORM_WAKER_SERVER_TYPE`: one type for every waker (`cpx22`) or
 * per-location overrides (`fsn1=cx23,ash=cpx21`); unlisted locations keep
 * the default.
 */
const parseWakerServerTypes = (
	value: string | undefined
): { all: string | undefined; byLocation: Map<LocationId, string> } => {
	const byLocation = new Map<LocationId, string>();
	let all: string | undefined;
	for (const item of splitList(value)) {
		const [left, right] = item.split("=", 2).map((part) => part.trim());
		const type = right ?? left ?? "";
		if (!SERVER_TYPE.test(type)) {
			throw new Error(
				`PLATFORM_WAKER_SERVER_TYPE: "${type}" is not a Hetzner server type`
			);
		}
		if (right === undefined) {
			all = type;
			continue;
		}
		const location = LocationIdSchema.safeParse(left);
		if (!location.success) {
			throw new Error(
				`PLATFORM_WAKER_SERVER_TYPE: unknown location "${left ?? ""}"`
			);
		}
		byLocation.set(location.data, type);
	}
	return { all, byLocation };
};

/**
 * The locations of a network zone, its default waker location
 * ({@link ZONE_WAKER_LOCATION}) first: the order in which `<zone>:<n>`
 * places wakers.
 */
export const zoneWakerLocations = (zone: NetworkZone): LocationId[] => {
	const first = ZONE_WAKER_LOCATION[zone];
	return [
		first,
		...LOCATION_LIST.filter(
			(location) => location.networkZone === zone && location.id !== first
		).map((location) => location.id),
	];
};

/**
 * One entry of `PLATFORM_WAKER_LOCATIONS`: a location (`fsn1`), a network
 * zone (`eu-central` = its waker location) or `<zone>:<n>` (n wakers, on
 * the first n locations of {@link zoneWakerLocations}).
 */
const parseWakerLocations = (item: string): LocationId[] => {
	const lowered = item.toLowerCase();
	const counted = ZONE_COUNT.exec(lowered);
	if (counted) {
		const zone = NetworkZoneSchema.safeParse(counted[1]);
		const count = Number(counted[2]);
		if (!zone.success) {
			throw new Error(
				`PLATFORM_WAKER_LOCATIONS: unknown network zone in "${item}" (expected one of ${NetworkZoneSchema.options.join(", ")})`
			);
		}
		const locations = zoneWakerLocations(zone.data);
		if (count < 1 || count > locations.length) {
			throw new Error(
				`PLATFORM_WAKER_LOCATIONS: "${item}" asks for ${count} wakers, network zone ${zone.data} has ${locations.length} location(s) (one waker per location: ${locations.join(", ")})`
			);
		}
		return locations.slice(0, count);
	}
	const zone = NetworkZoneSchema.safeParse(lowered);
	if (zone.success) {
		return [ZONE_WAKER_LOCATION[zone.data]];
	}
	const parsed = LocationIdSchema.safeParse(lowered);
	if (!parsed.success) {
		throw new Error(
			`PLATFORM_WAKER_LOCATIONS: unknown location "${item}" (expected one of ${LocationIdSchema.options.join(", ")}, a network zone: ${NetworkZoneSchema.options.join(", ")}, or <zone>:<count>)`
		);
	}
	return [parsed.data];
};

/**
 * Parse the wake-on-connect inputs (PLATFORM_WAKER_LOCATIONS,
 * PLATFORM_WAKER_SERVER_TYPE, WAKER_TOKEN). At most one waker per location
 * (a repeated location is listed once); several locations of one zone are
 * shards of that zone (Hetzner: at most 20 Floating IPs per server).
 */
export const readWakerInputs = (env: NodeJS.ProcessEnv): WakerInputs => {
	const locations: LocationId[] = [];
	for (const item of splitList(env.PLATFORM_WAKER_LOCATIONS)) {
		for (const location of parseWakerLocations(item)) {
			if (!locations.includes(location)) {
				locations.push(location);
			}
		}
	}
	const token = optional(env, "WAKER_TOKEN");
	if (locations.length > 0 && (token?.length ?? 0) < MIN_WAKER_TOKEN_LENGTH) {
		throw new Error(
			`WAKER_TOKEN (at least ${MIN_WAKER_TOKEN_LENGTH} characters) is required when PLATFORM_WAKER_LOCATIONS is set`
		);
	}
	const types = parseWakerServerTypes(env.PLATFORM_WAKER_SERVER_TYPE);
	return {
		nodes: locations.map((location) => ({
			location,
			serverType:
				types.byLocation.get(location) ??
				types.all ??
				defaultWakerServerType(location),
		})),
		token,
	};
};

/** Locations whose waker type was set with PLATFORM_WAKER_SERVER_TYPE (explicit wins). */
export const configuredWakerTypeLocations = (
	env: NodeJS.ProcessEnv
): LocationId[] => {
	const types = parseWakerServerTypes(env.PLATFORM_WAKER_SERVER_TYPE);
	return types.all
		? [...LocationIdSchema.options]
		: [...types.byLocation.keys()];
};

/**
 * Whether the Platform stack declares the wakers: only while the customer
 * VMs share the platform's project (`PROVISIONER_HCLOUD_TOKEN` unset or
 * equal to `HCLOUD_TOKEN`). Otherwise CustomerBase does.
 */
export const platformOwnsWakers = (env: NodeJS.ProcessEnv): boolean => {
	const provisioner = optional(env, "PROVISIONER_HCLOUD_TOKEN");
	return !provisioner || provisioner === optional(env, "HCLOUD_TOKEN");
};

/**
 * Whether the CustomerBase stack declares the wakers: its project
 * (`HCLOUD_TOKEN`) is not the platform's (`PLATFORM_HCLOUD_TOKEN`). The
 * complement of {@link platformOwnsWakers} as the workflow runs the two
 * stacks; without `PLATFORM_HCLOUD_TOKEN` it assumes separate projects.
 */
export const customerBaseOwnsWakers = (env: NodeJS.ProcessEnv): boolean => {
	const platform = optional(env, "PLATFORM_HCLOUD_TOKEN");
	return !platform || platform !== optional(env, "HCLOUD_TOKEN");
};

/**
 * v5 H5: the type each waker is deployed with. An explicitly configured
 * type wins; otherwise an existing waker keeps the type it runs (a type
 * change replaces the VM: new id, every Floating IP must be re-pointed);
 * a new waker gets the first in-stock candidate of
 * {@link WAKER_SERVER_TYPE_CANDIDATES} (the static default without stock
 * data).
 */
export const resolveWakerNodes = (
	nodes: readonly WakerNodeInputs[],
	context: {
		readonly configured: readonly LocationId[];
		readonly existing: Readonly<Partial<Record<LocationId, string>>>;
		readonly now?: Date;
		readonly stock: HetznerServerTypesResponse | undefined;
	}
): WakerNodeInputs[] =>
	nodes.map((node) => {
		if (context.configured.includes(node.location)) {
			return node;
		}
		const existing = context.existing[node.location];
		if (existing) {
			return { ...node, serverType: existing };
		}
		if (!context.stock) {
			return node;
		}
		return {
			...node,
			serverType: pickServerType(
				WAKER_SERVER_TYPE_CANDIDATES[node.location],
				node.location,
				context.stock,
				context.now
			),
		};
	});

interface ApiServer {
	labels?: Record<string, string>;
	server_type?: { name?: string };
}

/** Server types of the existing waker VMs in the token's project, by location. */
export async function fetchExistingWakerTypes(
	options: HetznerClientOptions
): Promise<Partial<Record<LocationId, string>>> {
	const servers = await hetznerList<ApiServer>("/servers", "servers", options, {
		label_selector: labelSelector({ "alchemy-game-cloud/role": "waker" }),
	});
	const types: Partial<Record<LocationId, string>> = {};
	for (const server of servers) {
		const location = LocationIdSchema.safeParse(
			server.labels?.["alchemy-game-cloud/location"]
		);
		const type = server.server_type?.name;
		if (location.success && type) {
			types[location.data] = type;
		}
	}
	return types;
}

/** Live stock of every server type (`GET /v1/server_types`). */
export async function fetchServerTypeStock(
	options: HetznerClientOptions
): Promise<HetznerServerTypesResponse> {
	return HetznerServerTypesResponseSchema.parse(
		await hetznerGet("/server_types", options, { per_page: 50 })
	);
}

/** Inbound rules of a waker VM: every catalog game port, ICMP, SSH for deploys. */
export const wakerFirewallRules = (
	sshAllowedCidrs: readonly string[]
): FirewallRule[] => [
	...wakerListenPorts().map(
		(port): FirewallRule => ({
			description: `game ${port.port}/${port.protocol}`,
			direction: "in",
			port: String(port.port),
			protocol: port.protocol,
			sourceIps: ANYWHERE,
		})
	),
	{ direction: "in", protocol: "icmp", sourceIps: ANYWHERE },
	{
		description: "SSH (alchemy deploys, operators)",
		direction: "in",
		port: "22",
		protocol: "tcp",
		sourceIps: sshAllowedCidrs.length > 0 ? [...sshAllowedCidrs] : ANYWHERE,
	},
];

/**
 * Logical ids of one location's waker resources. Alchemy keys a stack's
 * resources by id regardless of type, so they must be pairwise distinct
 * (a Service sharing the Server's id would silently resolve to the Server).
 */
export const wakerResourceIds = (location: string) => ({
	firewall: `WakerFirewall-${location}`,
	server: `Waker-${location}`,
	service: wakerServiceId(location),
});

/** Labels of a waker's Server and Firewall (looked up by role + location). */
export const wakerLabels = (location: LocationId): Record<string, string> => ({
	"alchemy-game-cloud/location": location,
	"alchemy-game-cloud/role": "waker",
});

export interface WakerShared {
	readonly apiHost: string;
	/**
	 * Operator keys written to root's authorized_keys by cloud-init
	 * (CustomerBase: Hetzner SSH keys are per project and unique per
	 * fingerprint, so the platform's cannot be reused).
	 */
	readonly authorizedKeys?: readonly string[];
	/**
	 * v7 L5 (`INFRA_HOST_KEYS=1`): the stack's host key seed. Each waker VM
	 * gets its own key derived from it (input: the Server's logical id),
	 * pinned by the WakerService deploy. Unset: today's unpinned waker.
	 */
	readonly hostKeySeed?: Output<Redacted.Redacted<string>>;
	/** Sources of tcp/22: must admit whatever deploys the WakerService (the CI runner). */
	readonly sshAllowedCidrs: readonly string[];
	/** Hetzner SSH keys (Platform stack only; keeps its existing wakers unchanged). */
	readonly sshKeys?: SshKey[];
	readonly token: string;
}

/** Comment of a waker VM's host key. */
export const wakerHostKeyComment = (location: string): string =>
	`alchemy-waker-${location}`;

/** One waker VM + firewall + unit for a location. */
export const deployWaker = (node: WakerNodeInputs, shared: WakerShared) =>
	Effect.gen(function* () {
		const labels = wakerLabels(node.location);
		const ids = wakerResourceIds(node.location);
		const firewall = yield* Firewall(ids.firewall, {
			labels,
			rules: wakerFirewallRules(shared.sshAllowedCidrs),
		});
		const script = shared.authorizedKeys?.length
			? wakerUserData({ authorizedKeys: shared.authorizedKeys })
			: wakerUserData();
		const hostKey = shared.hostKeySeed
			? hostKeyFor(
					shared.hostKeySeed,
					ids.server,
					wakerHostKeyComment(node.location)
				)
			: undefined;
		const server = yield* Server(ids.server, {
			firewalls: [firewall],
			image: "ubuntu-24.04",
			labels,
			location: node.location,
			serverType: node.serverType,
			...(shared.sshKeys ? { sshKeys: shared.sshKeys } : {}),
			// Disabled: exactly the v6 script (no VM replacement).
			userData: hostKey
				? (mapOutput(hostKey, (key) =>
						firstBootUserData(script, key)
					) as unknown as string)
				: script,
		});
		const bundleDir = yield* buildWakerBundle;
		yield* wakerServiceFor(node.location).pipe(
			Effect.provideService(WakerDeployment, {
				bundleDir,
				env: {
					WAKER_CONTROL_PLANE_URL: `https://${shared.apiHost}`,
					WAKER_INTERFACE: "eth0",
					WAKER_LOCATION: node.location,
					WAKER_LOG_LEVEL: "info",
					// Saves the metadata lookup; the waker falls back to it.
					WAKER_SERVER_ID: mapOutput(
						server.id as unknown as Output<number>,
						String
					),
					// Only this waker's derived credential, never the master token.
					WAKER_TOKEN: mapOutput(server.id as unknown as Output<number>, (id) =>
						wakerNodeToken(shared.token, node.location, id)
					),
				},
				...hostPublicKeyOf(hostKey),
				server,
			})
		);
		return {
			...hostKeyOutputs(hostKey),
			ipv4: server.ipv4,
			serverId: server.id,
		};
	});

/**
 * v5 H5: waker types at plan time (existing type kept, in-stock candidate
 * for a new one), looked up with `token`, the token of the project the
 * wakers are deployed in. A failed lookup is a warning, never a failed
 * deploy: the configured/static types are used instead.
 */
export const planWakerNodes = (input: {
	readonly configured: readonly LocationId[];
	readonly token: string | undefined;
	readonly wakers: WakerInputs;
}) =>
	Effect.gen(function* () {
		const { token } = input;
		const { nodes } = input.wakers;
		if (!(token && input.wakers.token) || nodes.length === 0) {
			return nodes;
		}
		const lookup = yield* Effect.tryPromise(() =>
			Promise.all([
				fetchExistingWakerTypes({ token }),
				fetchServerTypeStock({ token }),
			])
		).pipe(
			Effect.catch((error) =>
				Effect.logWarning(
					`Waker type lookup failed, using the configured/default types: ${String(error)}`
				).pipe(Effect.as(undefined))
			)
		);
		if (!lookup) {
			return nodes;
		}
		const [existing, stock] = lookup;
		return resolveWakerNodes(nodes, {
			configured: input.configured,
			existing,
			stock,
		});
	});
