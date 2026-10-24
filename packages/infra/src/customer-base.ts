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
 * its public ports, ICMP and SSH from the control plane. Game server
 * stages reference it by id (`GS_FIREWALL_ID`) instead of declaring their
 * own, so the account total becomes 4 game Firewalls + 1 control + 1 per
 * waker (+ a small extras Firewall only for servers with extra ports or
 * SFTP), instead of one per server against Hetzner's limit of 50.
 *
 * SSH sources, first match:
 *   1. `GS_SSH_ALLOWED_CIDRS` (same knob as the per-server Firewall),
 *   2. the control plane's IPv4 /32, looked up by label
 *      (`alchemy-game-cloud/role=control-plane`) with `PLATFORM_HCLOUD_TOKEN`
 *      (the platform project is a different project),
 *   3. anywhere, with a plan-time warning (deploys still work: SSH is
 *      key-only and password auth is off).
 *
 * Redeploy it whenever the control VM is replaced (new IPv4) or a game's
 * ports change; the workflow deploys it after every Platform deploy.
 */
import type { GameDefinition, GameId } from "@alchemy/shared/games";
import { GAME_LIST } from "@alchemy/shared/games";
import { Stack } from "alchemy";
import { Firewall, type FirewallRule, providers } from "alchemy/Hetzner";
import { Effect } from "effect";

import {
	gameFirewallLabels,
	gameFirewallResourceId,
	LABEL_PREFIX,
} from "./game-firewalls";
import { gameFirewallRules } from "./game-server";
import type { HetznerClientOptions } from "./hetzner-api";
import { hetznerList, labelSelector } from "./hetzner-api";
import { stateLayer } from "./state";

export const CUSTOMER_BASE_STACK_NAME = "CustomerBase";

const ANYWHERE = ["0.0.0.0/0", "::/0"];
const CIDR = /^[0-9a-fA-F:.]+\/\d{1,3}$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LIST_SEPARATOR = /[,\n]/;

export type SshSourceKind = "configured" | "control-plane" | "anywhere";

export interface CustomerBaseInputs {
	/** `GS_SSH_ALLOWED_CIDRS` when set, else undefined (resolved at plan time). */
	readonly configuredSshCidrs: string[] | undefined;
	readonly games: readonly GameDefinition[];
	/** Token of the platform project, to find the control plane's address. */
	readonly platformToken: string | undefined;
}

export interface GameFirewallPlan {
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
		games: GAME_LIST,
		platformToken: env.PLATFORM_HCLOUD_TOKEN?.trim() || undefined,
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

/** The Firewall of every catalog game (pure; the program declares exactly these). */
export const customerBasePlan = (
	games: readonly GameDefinition[],
	sshCidrs: string[]
): GameFirewallPlan[] =>
	games.map((game) => ({
		gameId: game.id,
		id: gameFirewallResourceId(game.id),
		labels: gameFirewallLabels(game.id),
		rules: gameFirewallRules(game, sshCidrs),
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

const customerBaseProgram = Effect.gen(function* () {
	const inputs = yield* Effect.sync(() => readCustomerBaseInputs());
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
	for (const plan of customerBasePlan(inputs.games, ssh.cidrs)) {
		const firewall = yield* Firewall(plan.id, {
			labels: plan.labels,
			rules: plan.rules,
		});
		firewallIds[plan.gameId] = firewall.id;
	}

	return {
		/** Game id -> Hetzner Firewall id (`GS_FIREWALL_ID` of that game's servers). */
		firewallIds,
		/** Where tcp/22 is allowed from. */
		sshSources: ssh.cidrs,
	};
});

export default Stack(
	CUSTOMER_BASE_STACK_NAME,
	{
		providers: providers(),
		state: stateLayer(),
	},
	customerBaseProgram
);
