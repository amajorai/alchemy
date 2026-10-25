/**
 * v7 L5 rollout: turning host keys on (or off) for a VM that already runs.
 *
 * Plans run through the real Alchemy engine (patched `Hetzner.Server` diff
 * and `Random` provider) against an in-memory state that holds a deployed
 * Server, so they show what a deploy would do without touching Hetzner.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { Server, ServerProvider } from "alchemy/Hetzner/Server";
import { map as mapOutput, type Output } from "alchemy/Output";
import { make as makePlan } from "alchemy/Plan";
import { RandomProvider } from "alchemy/Random";
import { make as makeStack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { InMemoryService, State } from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";

import {
	GAME_HOST_KEY_COMMENT,
	GAME_VM_ID,
	gameServerVmLabels,
	HOST_KEYS_LABEL,
	networkOnlyHostKeysError,
} from "../src/game-server";
import {
	declareHostKeySeed,
	deriveHostKeySeed,
	firstBootUserData,
	HOST_KEY_SEED_BYTES,
	HOST_KEY_SEED_ID,
	type HostKey,
	hostKeyFor,
	hostKeyFromSeed,
} from "../src/host-keys";

const STACK = "HostKeyRollout";
const STAGE = "test";
const SCRIPT = "#!/bin/bash\necho boot\n";
const SEED = "ab".repeat(32);
const PLATFORM_SEED_ALWAYS =
	/const hostKeySeed = yield\* declareHostKeySeed;\n\t\tif \(!enabled\)/;
const VM_PROPS = {
	image: "ubuntu-24.04",
	location: "nbg1",
	serverType: "cpx21",
} as const;

const wrapped = (seedHex: string): string =>
	firstBootUserData(
		SCRIPT,
		hostKeyFromSeed(
			deriveHostKeySeed(seedHex, GAME_VM_ID),
			GAME_HOST_KEY_COMMENT
		)
	);

const row = (
	logicalId: string,
	resourceType: string,
	props: Record<string, unknown>,
	attr: Record<string, unknown>
) => ({
	attr,
	bindings: [],
	downstream: [],
	fqn: logicalId,
	instanceId: `${logicalId}-instance`,
	logicalId,
	namespace: undefined,
	props,
	providerVersion: 0,
	resourceType,
	status: "created" as const,
});

/** A running VM deployed with `userData`, plus the seed row when `seed` is set. */
const deployedState = (userData: string, seed?: string) => ({
	[GAME_VM_ID]: row(
		GAME_VM_ID,
		"Hetzner.Server",
		{ ...VM_PROPS, userData },
		{
			id: 4242,
			image: VM_PROPS.image,
			location: VM_PROPS.location,
			name: "vm",
			serverId: 4242,
			serverType: VM_PROPS.serverType,
		}
	),
	...(seed === undefined
		? {}
		: {
				[HOST_KEY_SEED_ID]: row(
					HOST_KEY_SEED_ID,
					"Alchemy.Random",
					{ bytes: HOST_KEY_SEED_BYTES },
					{ text: Redacted.make(seed) }
				),
			}),
});

/** The game stack's shape: the seed is always declared, the key only with host keys on. */
const program = (hostKeys: boolean) =>
	Effect.gen(function* () {
		const seed = yield* declareHostKeySeed;
		const hostKey = hostKeys
			? hostKeyFor(seed, GAME_VM_ID, GAME_HOST_KEY_COMMENT)
			: undefined;
		yield* Server(GAME_VM_ID, {
			...VM_PROPS,
			userData: (hostKey
				? mapOutput(hostKey, (key: HostKey) => firstBootUserData(SCRIPT, key))
				: firstBootUserData(SCRIPT, undefined)) as unknown as Output<string>,
		} as never);
	});

interface PlannedResources {
	readonly resources: Record<string, { readonly action: string }>;
}

const planActions = async (input: {
	readonly force?: boolean;
	readonly hostKeys: boolean;
	readonly rows: Record<string, unknown>;
}): Promise<Record<string, string>> => {
	const state = Layer.succeed(
		State,
		InMemoryService({ [STACK]: { [STAGE]: input.rows } } as never)
	);
	const planned = program(input.hostKeys).pipe(
		makeStack({
			name: STACK,
			providers: Layer.mergeAll(ServerProvider(), RandomProvider()),
			state,
		} as never) as never,
		Effect.flatMap(
			(compiled: { services: never }) =>
				makePlan(compiled as never, { force: input.force ?? false }).pipe(
					Effect.provide(compiled.services)
				) as unknown as Effect.Effect<PlannedResources>
		),
		Effect.provideService(Stage, STAGE),
		provideFreshArtifactStore,
		Effect.scoped
	) as unknown as Effect.Effect<PlannedResources>;
	const plan = await Effect.runPromise(planned);
	return Object.fromEntries(
		Object.entries(plan.resources).map(([id, node]) => [id, node.action])
	);
};

describe("L5 rollout: host keys on a running VM", () => {
	test("first deploy with the flag on and no seed in state replaces the VM (patched diff)", async () => {
		const actions = await planActions({
			hostKeys: true,
			rows: deployedState(SCRIPT),
		});
		expect(actions[HOST_KEY_SEED_ID]).toBe("create");
		// Unpatched Alchemy planned `update` here: the VM kept cloud-init's
		// random host keys while the agent deploy pinned the derived one.
		expect(actions[GAME_VM_ID]).toBe("replace");
	});

	test("with the seed already in state the wrapped userData resolves and replaces the VM", async () => {
		const actions = await planActions({
			hostKeys: true,
			rows: deployedState(SCRIPT, SEED),
		});
		expect(actions[HOST_KEY_SEED_ID]).toBe("noop");
		expect(actions[GAME_VM_ID]).toBe("replace");
	});

	test("flag off: the always-declared seed changes nothing on a running VM", async () => {
		const fresh = await planActions({
			hostKeys: false,
			rows: deployedState(SCRIPT),
		});
		expect(fresh[HOST_KEY_SEED_ID]).toBe("create");
		expect(fresh[GAME_VM_ID]).toBe("noop");
		const seeded = await planActions({
			hostKeys: false,
			rows: deployedState(SCRIPT, SEED),
		});
		expect(seeded[HOST_KEY_SEED_ID]).toBe("noop");
		expect(seeded[GAME_VM_ID]).toBe("noop");
	});

	test("a pinned VM stays put, also under --force (Random exposes its stable text)", async () => {
		const rows = deployedState(wrapped(SEED), SEED);
		expect((await planActions({ hostKeys: true, rows }))[GAME_VM_ID]).toBe(
			"noop"
		);
		expect(
			(await planActions({ force: true, hostKeys: true, rows }))[GAME_VM_ID]
		).not.toBe("replace");
	});

	test("turning the flag off replaces a pinned VM", async () => {
		const actions = await planActions({
			hostKeys: false,
			rows: deployedState(wrapped(SEED), SEED),
		});
		expect(actions[GAME_VM_ID]).toBe("replace");
	});
});

describe("L5 rollout: GS_NETWORK_ONLY host key backstop", () => {
	const base = { networkOnly: true, running: true };

	test("refuses a network job whose host key mode differs from the running VM", () => {
		expect(
			networkOnlyHostKeysError({ ...base, declared: true, deployed: false })
		).toContain("GS_HOST_KEYS=1");
		expect(
			networkOnlyHostKeysError({ ...base, declared: false, deployed: true })
		).toContain("deployed with a pinned host key");
	});

	test("allows matching modes, non-network jobs, hibernated stacks and no VM", () => {
		expect(
			networkOnlyHostKeysError({ ...base, declared: true, deployed: true })
		).toBeNull();
		expect(
			networkOnlyHostKeysError({ ...base, declared: false, deployed: false })
		).toBeNull();
		expect(
			networkOnlyHostKeysError({
				declared: true,
				deployed: false,
				networkOnly: false,
				running: true,
			})
		).toBeNull();
		expect(
			networkOnlyHostKeysError({
				declared: true,
				deployed: false,
				networkOnly: true,
				running: false,
			})
		).toBeNull();
		expect(
			networkOnlyHostKeysError({ ...base, declared: true, deployed: null })
		).toBeNull();
	});

	test("the VM label records the host key mode; off keeps today's labels", () => {
		const labels = { "alchemy-game-cloud/slug": "s-1" };
		expect(gameServerVmLabels(labels, false)).toBe(labels);
		expect(gameServerVmLabels(labels, true)).toEqual({
			...labels,
			[HOST_KEYS_LABEL]: "1",
		});
	});

	test("every stack declares its seed whether or not host keys are on (source check)", () => {
		const src = (file: string) =>
			readFileSync(join(import.meta.dir, "../src", file), "utf8");
		expect(src("game-server.ts")).toContain(
			"const hostKeySeed = yield* declareHostKeySeed;"
		);
		expect(src("platform.ts")).toMatch(PLATFORM_SEED_ALWAYS);
		expect(src("customer-base.ts")).toContain(
			"const declaredSeed = yield* declareHostKeySeed;"
		);
	});
});
