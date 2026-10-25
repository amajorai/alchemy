/**
 * "CustomerBase" stack (v5 B4): shared resources of the customer Hetzner
 * project, deployed with the customer-project token
 * (`HCLOUD_TOKEN=$PROVISIONER_HCLOUD_TOKEN`) after the Platform stack:
 *
 *   bun packages/infra/node_modules/alchemy/bin/cli.js deploy \
 *     --config packages/infra/src/customer-base.ts --stage prod --yes --no-input
 *
 * Declares one Hetzner Firewall per catalog game, labelled
 * `alchemy-game-cloud/role=game-firewall` + `alchemy-game-cloud/game=<id>`
 * (./game-firewalls.ts), with the rules every server of that game needs:
 * its public ports, SFTP (nothing listens unless the agent enables it;
 * password auth issued through the control plane), ICMP and SSH from the
 * control plane. Game server stages reference it by id (`GS_FIREWALL_ID`)
 * instead of declaring their own, so the account total becomes 4 game
 * Firewalls + 1 control + 1 per waker (+ a small extras Firewall only for
 * servers with extra ports), instead of one per server against Hetzner's
 * account-wide limit of 50 (all projects count).
 *
 * Wakers (wake-on-connect, ./wakers.ts): declared here, in the customer
 * project, because a Floating IP can only be assigned to a server of its
 * own project and the game servers' Floating IPs live here. Inputs:
 * `PLATFORM_WAKER_LOCATIONS`, `PLATFORM_WAKER_SERVER_TYPE`, `WAKER_TOKEN`,
 * `PLATFORM_API_HOST` (or `PLATFORM_DOMAIN` -> api.<domain>),
 * `PLATFORM_SSH_KEYS` (written to authorized_keys) and
 * `PLATFORM_SSH_ALLOWED_CIDRS` (tcp/22 of the waker Firewall; it must admit
 * the CI runner that deploys the WakerService, so not the control-plane
 * /32; default anywhere). Skipped while the customer VMs share the
 * platform's project (`PLATFORM_HCLOUD_TOKEN` == `HCLOUD_TOKEN`): the
 * Platform stack declares them then.
 *
 * SSH sources, first match:
 *   1. `GS_SSH_ALLOWED_CIDRS` (same knob as the per-server Firewall),
 *   2. the control plane's IPv4 /32, looked up by label
 *      (`alchemy-game-cloud/role=control-plane`) with `PLATFORM_HCLOUD_TOKEN`
 *      (the platform project is a different project),
 *   3. anywhere, with a plan-time warning (deploys still work: SSH is
 *      key-only and password auth is off).
 *
 * Ownership and safety (alchemy@2.0.0-beta.83 semantics, re-check on upgrade):
 *   - Game server stages reference the shared Firewall as a `{ id }` stub,
 *     never as a resource of their own, so destroying (or hibernating) a
 *     customer stage never deletes it; Hetzner just drops that server from
 *     the Firewall's `applied_to`.
 *   - The servers attach the Firewall from their side (`Server.firewalls`).
 *     alchemy's Firewall reconcile detaches every server that is not in the
 *     Firewall's `applyTo`, so this stack declares, at plan time, every
 *     server the Firewall is applied to that still exists plus every
 *     server labelled with the game ({@link fetchGameFirewallTargets}).
 *     A server created between the plan and the reconcile can still be
 *     detached, so the workflow runs `scripts/heal-game-firewalls.ts`
 *     right after this stack. Without the customer-project token
 *     (`HCLOUD_TOKEN`) the plan fails instead of detaching anything.
 *   - The Firewalls are retained on delete (`RemovalPolicy.retain`): an
 *     `alchemy destroy` of this stack, or a game leaving the catalog, only
 *     forgets them, because deleting one would first detach it from every
 *     server of that game. `CUSTOMER_BASE_DELETE_FIREWALLS=true` opts into
 *     real deletion (only once no server uses them).
 *
 * Redeploy it whenever the control VM is replaced (new IPv4) or a game's
 * ports change; the workflow deploys it after every Platform deploy.
 */
import type { GameDefinition, GameId } from "@alchemy/shared/games";
import { GAME_LIST } from "@alchemy/shared/games";
import type { LocationId } from "@alchemy/shared/plans";
import { RemovalPolicy, Stack } from "alchemy";
import { Firewall, type FirewallRule, providers } from "alchemy/Hetzner";
import { RandomProvider } from "alchemy/Random";
import { Effect, Layer } from "effect";

import { normalizeDomain } from "./dns";
import {
	fetchGameFirewallTargets,
	gameFirewallLabels,
	gameFirewallResourceId,
	LABEL_PREFIX,
} from "./game-firewalls";
import { NO_NETWORK_EXTRAS } from "./game-network";
import { gameFirewallRules } from "./game-server";
import type { HetznerClientOptions } from "./hetzner-api";
import { hetznerList, labelSelector } from "./hetzner-api";
import { declareHostKeySeed, hostKeysEnabled } from "./host-keys";
import { stateLayer } from "./state";
import type { WakerInputs } from "./wakers";
import {
	configuredWakerTypeLocations,
	customerBaseOwnsWakers,
	deployWaker,
	planWakerNodes,
	readWakerInputs,
} from "./wakers";

export const CUSTOMER_BASE_STACK_NAME = "CustomerBase";

const ANYWHERE = ["0.0.0.0/0", "::/0"];
const CIDR = /^[0-9a-fA-F:.]+\/\d{1,3}$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LIST_SEPARATOR = /[,\n]/;

export type SshSourceKind = "configured" | "control-plane" | "anywhere";

export interface CustomerBaseInputs {
	/** `GS_SSH_ALLOWED_CIDRS` when set, else undefined (resolved at plan time). */
	readonly configuredSshCidrs: string[] | undefined;
	/** `CUSTOMER_BASE_DELETE_FIREWALLS=true`: a delete really deletes (default: retain). */
	readonly deleteFirewalls: boolean;
	readonly games: readonly GameDefinition[];
	/** Token of the platform project, to find the control plane's address. */
	readonly platformToken: string | undefined;
	/** Customer-project token (`HCLOUD_TOKEN`), to read the current attachments. */
	readonly token: string | undefined;
	/** Wake-on-connect wakers of the customer project; null = not declared here. */
	readonly wakers: CustomerWakerInputs | null;
}

export interface CustomerWakerInputs {
	/** Host the wakers call (`PLATFORM_API_HOST`, else `api.<PLATFORM_DOMAIN>`). */
	readonly apiHost: string;
	/** `PLATFORM_SSH_KEYS`, written to each waker's authorized_keys. */
	readonly authorizedKeys: string[];
	/** Locations whose waker type is set explicitly. */
	readonly configured: LocationId[];
	readonly inputs: WakerInputs;
	/** `PLATFORM_SSH_ALLOWED_CIDRS` (tcp/22; must admit the deploying CI runner). */
	readonly sshAllowedCidrs: string[];
}

export interface GameFirewallPlan {
	/** Servers the Firewall stays applied to (see the module comment). */
	readonly applyTo: { readonly serverId: number }[];
	readonly gameId: GameId;
	readonly id: string;
	readonly labels: Record<string, string>;
	readonly rules: FirewallRule[];
}

const splitList = (value: string | undefined): string[] =>
	(value ?? "")
		.split(LIST_SEPARATOR)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

export const readCustomerBaseInputs = (
	env: NodeJS.ProcessEnv = process.env
): CustomerBaseInputs => {
	const configured = splitList(env.GS_SSH_ALLOWED_CIDRS);
	for (const cidr of configured) {
		if (!CIDR.test(cidr)) {
			throw new Error(`GS_SSH_ALLOWED_CIDRS entry "${cidr}" is not a CIDR`);
		}
	}
	return {
		configuredSshCidrs: configured.length > 0 ? configured : undefined,
		deleteFirewalls: env.CUSTOMER_BASE_DELETE_FIREWALLS === "true",
		games: GAME_LIST,
		platformToken: env.PLATFORM_HCLOUD_TOKEN?.trim() || undefined,
		token: env.HCLOUD_TOKEN?.trim() || undefined,
		wakers: readCustomerWakerInputs(env),
	};
};

/** The waker inputs of this stack (see the module comment); null = none here. */
export const readCustomerWakerInputs = (
	env: NodeJS.ProcessEnv
): CustomerWakerInputs | null => {
	const inputs = readWakerInputs(env);
	if (inputs.nodes.length === 0 || !customerBaseOwnsWakers(env)) {
		return null;
	}
	const domain = env.PLATFORM_DOMAIN?.trim();
	const apiHost =
		env.PLATFORM_API_HOST?.trim() ||
		(domain ? `api.${normalizeDomain(domain)}` : undefined);
	if (!apiHost) {
		throw new Error(
			"CustomerBase: PLATFORM_API_HOST or PLATFORM_DOMAIN is required with PLATFORM_WAKER_LOCATIONS (the wakers call the control plane)"
		);
	}
	const sshAllowedCidrs = splitList(env.PLATFORM_SSH_ALLOWED_CIDRS);
	for (const cidr of sshAllowedCidrs) {
		if (!CIDR.test(cidr)) {
			throw new Error(
				`PLATFORM_SSH_ALLOWED_CIDRS entry "${cidr}" is not a CIDR`
			);
		}
	}
	return {
		apiHost,
		authorizedKeys: splitList(env.PLATFORM_SSH_KEYS),
		configured: configuredWakerTypeLocations(env),
		inputs,
		sshAllowedCidrs,
	};
};

interface ApiServer {
	public_net?: { ipv4?: { ip?: string } | null } | null;
}

/** `/32`s of the control-plane VMs in the platform project (label lookup). */
export async function fetchControlPlaneCidrs(
	options: HetznerClientOptions
): Promise<string[]> {
	const servers = await hetznerList<ApiServer>("/servers", "servers", options, {
		label_selector: labelSelector({
			[`${LABEL_PREFIX}/role`]: "control-plane",
		}),
	});
	const cidrs = servers
		.map((server) => server.public_net?.ipv4?.ip)
		.filter((ip): ip is string => typeof ip === "string" && IPV4.test(ip))
		.map((ip) => `${ip}/32`);
	return [...new Set(cidrs)].sort();
}

/** SSH sources of the shared Firewalls (see the module comment for the order). */
export const resolveSshSources = (input: {
	readonly configured: string[] | undefined;
	readonly controlPlane: string[] | undefined;
}): { cidrs: string[]; kind: SshSourceKind } => {
	if (input.configured && input.configured.length > 0) {
		return { cidrs: input.configured, kind: "configured" };
	}
	if (input.controlPlane && input.controlPlane.length > 0) {
		return { cidrs: input.controlPlane, kind: "control-plane" };
	}
	return { cidrs: ANYWHERE, kind: "anywhere" };
};

/**
 * The Firewall of every catalog game (pure; the program declares exactly
 * these). SFTP is open on every shared Firewall (nothing listens unless
 * the agent enables it), so SFTP never needs a per-server Firewall.
 */
export const customerBasePlan = (
	games: readonly GameDefinition[],
	sshCidrs: string[],
	attachments: Partial<Record<GameId, readonly number[]>> = {}
): GameFirewallPlan[] =>
	games.map((game) => ({
		applyTo: (attachments[game.id] ?? []).map((serverId) => ({ serverId })),
		gameId: game.id,
		id: gameFirewallResourceId(game.id),
		labels: gameFirewallLabels(game.id),
		rules: gameFirewallRules(game, sshCidrs, {
			...NO_NETWORK_EXTRAS,
			sftpEnabled: true,
		}),
	}));

const lookupControlPlane = (token: string | undefined) =>
	token
		? Effect.tryPromise({
				catch: (cause) =>
					new Error(
						`CustomerBase: control-plane lookup with PLATFORM_HCLOUD_TOKEN failed: ${cause instanceof Error ? cause.message : String(cause)}`
					),
				try: () => fetchControlPlaneCidrs({ token }),
			}).pipe(Effect.orDie)
		: Effect.succeed(undefined);

const lookupAttachments = (token: string | undefined) =>
	Effect.tryPromise({
		catch: (cause) =>
			new Error(
				`CustomerBase: reading the shared Firewalls' attachments failed (deploying without them would detach the Firewalls from every customer server): ${cause instanceof Error ? cause.message : String(cause)}`
			),
		try: () => {
			if (!token) {
				throw new Error("HCLOUD_TOKEN (customer project) is not set");
			}
			return fetchGameFirewallTargets({ token });
		},
	}).pipe(Effect.orDie);

const customerBaseProgram = Effect.gen(function* () {
	const inputs = yield* Effect.sync(() => readCustomerBaseInputs());
	const attachments = yield* lookupAttachments(inputs.token);
	const controlPlane = inputs.configuredSshCidrs
		? undefined
		: yield* lookupControlPlane(inputs.platformToken);
	const ssh = resolveSshSources({
		configured: inputs.configuredSshCidrs,
		controlPlane,
	});
	if (ssh.kind === "anywhere") {
		yield* Effect.logWarning(
			"CustomerBase: SSH (tcp/22) on the shared game Firewalls is open to anywhere. Set GS_SSH_ALLOWED_CIDRS or PLATFORM_HCLOUD_TOKEN so only the control plane can reach it."
		);
	}

	const firewallIds: Record<string, unknown> = {};
	for (const plan of customerBasePlan(inputs.games, ssh.cidrs, attachments)) {
		const firewall = yield* Firewall(plan.id, {
			applyTo: plan.applyTo,
			labels: plan.labels,
			rules: plan.rules,
		}).pipe(RemovalPolicy.retain(!inputs.deleteFirewalls));
		firewallIds[plan.gameId] = firewall.id;
	}

	const wakers: Record<string, Record<string, unknown>> = {};
	const wakerInputs = inputs.wakers;
	const wakerToken = wakerInputs?.inputs.token;
	if (wakerInputs && wakerToken) {
		const nodes = yield* planWakerNodes({
			configured: wakerInputs.configured,
			token: inputs.token,
			wakers: wakerInputs.inputs,
		});
		if (wakerInputs.sshAllowedCidrs.length === 0) {
			yield* Effect.logWarning(
				"CustomerBase: SSH (tcp/22) on the waker Firewalls is open to anywhere. Set PLATFORM_SSH_ALLOWED_CIDRS (it must include the CI runner that deploys the waker unit)."
			);
		}
		// v7 L5: INFRA_HOST_KEYS=1 pins each waker's SSH host key. The seed
		// is declared even when off, so turning the flag on later replaces
		// the wakers instead of updating them in place (see platform.ts).
		const declaredSeed = yield* declareHostKeySeed;
		const hostKeySeed = hostKeysEnabled(process.env) ? declaredSeed : undefined;
		for (const node of nodes) {
			wakers[node.location] = yield* deployWaker(node, {
				apiHost: wakerInputs.apiHost,
				authorizedKeys: wakerInputs.authorizedKeys,
				...(hostKeySeed ? { hostKeySeed } : {}),
				sshAllowedCidrs: wakerInputs.sshAllowedCidrs,
				token: wakerToken,
			});
		}
	}

	return {
		/** Game id -> Hetzner Firewall id (`GS_FIREWALL_ID` of that game's servers). */
		firewallIds,
		/** Where tcp/22 is allowed from. */
		sshSources: ssh.cidrs,
		/** Waker VMs by location (wake-on-connect), customer project. */
		wakers,
	};
});

export default Stack(
	CUSTOMER_BASE_STACK_NAME,
	{
		// RandomProvider: the v7 L5 host key seed (`Random("HostKeySeed")`).
		providers: Layer.mergeAll(providers(), RandomProvider()),
		state: stateLayer(),
	},
	customerBaseProgram
);
