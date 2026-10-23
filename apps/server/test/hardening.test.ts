import { describe, expect, test } from "bun:test";
import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import { accessFor, OWNER_ACCESS } from "@alchemy/shared/permissions";
import {
	requiredStepPermissions,
	type ScheduleStep,
} from "@alchemy/shared/schedules";

import { BillingService } from "../src/billing/service";
import { ApiHttpError } from "../src/lib/errors";
import type { JobQueue } from "../src/provisioner/queue";
import { ServerBus } from "../src/realtime/bus";
import { assertStepPermissions } from "../src/routes/schedules";
import { needsAutoWakeReapply } from "../src/routes/servers";
import { onlinePlayers, type StepDeps } from "../src/scheduler/steps";
import { queueWake } from "../src/services/power";
import { ServerStore } from "../src/services/server-store";

const SERVER_ID = "507f1f77bcf86cd799439011";

function fakeServer(fields: Record<string, unknown> = {}): GameServerDoc {
	return {
		_id: { toString: () => SERVER_ID },
		desiredState: "hibernated",
		status: "hibernated",
		suspendedAt: null,
		...fields,
	} as unknown as GameServerDoc;
}

describe("schedule step permissions", () => {
	const steps: ScheduleStep[] = [
		{ seconds: 5, type: "wait" },
		{ command: "op attacker", type: "command" },
	];

	test("maps steps to the permissions they exercise", () => {
		expect(requiredStepPermissions([{ type: "wait" }])).toEqual([]);
		expect(
			requiredStepPermissions([
				{ type: "power" },
				{ type: "wake" },
				{ type: "hibernate" },
				{ type: "backup" },
				{ type: "command" },
			]).sort()
		).toEqual(["backups", "console.write", "power"]);
	});

	test("schedules alone cannot arm a console command", () => {
		expect(() =>
			assertStepPermissions(accessFor("member", ["schedules"]), steps)
		).toThrow(ApiHttpError);
		expect(() =>
			assertStepPermissions(
				accessFor("member", ["schedules", "console.write"]),
				steps
			)
		).not.toThrow();
		expect(() => assertStepPermissions(OWNER_ACCESS, steps)).not.toThrow();
	});
});

describe("queueWake billing gate", () => {
	const billing = new BillingService({
		mode: "subscription",
		polar: null,
		products: {},
		queue: {} as JobQueue,
		store: new ServerStore(new ServerBus(), { dnsZone: null }),
		successUrl: "https://app.test/success",
	});

	test("an ended subscription period cannot be woken by hand (402)", async () => {
		const server = fakeServer({
			billing: {
				currentPeriodEnd: new Date(Date.now() - 60_000),
				mode: "subscription",
				subscriptionId: "sub_1",
			},
		});
		const deps = {
			billing,
			queue: {} as JobQueue,
			store: {} as ServerStore,
		};
		const error = await queueWake(deps, server, "user-1").catch(
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(ApiHttpError);
		expect((error as ApiHttpError).status).toBe(402);
	});
});

describe("onlyWhenEmpty player count", () => {
	function deps(options: {
		online: number;
		state: string;
		statsOnline?: number;
		supported: boolean;
	}): StepDeps {
		return {
			billing: { canRun: () => true },
			bus: new ServerBus(),
			hub: {
				call: ((_id: string, method: string) =>
					Promise.resolve(
						method === "players.list"
							? {
									fetchedAt: Date.now(),
									max: 20,
									online: options.online,
									players: [],
									source: "rcon",
									supported: options.supported,
								}
							: {
									config: null,
									state: options.state,
									stats:
										options.statsOnline === undefined
											? null
											: { players: { max: 20, online: options.statsOnline } },
								}
					)) as StepDeps["hub"]["call"],
				hasFeature: () => true,
				isConnected: () => true,
				waitForConnection: () => Promise.resolve(true),
			},
			queue: {} as JobQueue,
			store: {} as ServerStore,
		};
	}
	const active = fakeServer({ status: "active" });

	test("a supported snapshot is trusted", async () => {
		expect(
			await onlinePlayers(
				deps({ online: 3, state: "running", supported: true }),
				active
			)
		).toBe(3);
	});

	test("an unknown count while running fails instead of reading 0", async () => {
		await expect(
			onlinePlayers(
				deps({ online: 0, state: "running", supported: false }),
				active
			)
		).rejects.toThrow("Could not determine online players");
	});

	test("an unknown count falls back to status stats, or 0 when stopped", async () => {
		expect(
			await onlinePlayers(
				deps({
					online: 0,
					state: "running",
					statsOnline: 7,
					supported: false,
				}),
				active
			)
		).toBe(7);
		expect(
			await onlinePlayers(
				deps({ online: 0, state: "stopped", supported: false }),
				active
			)
		).toBe(0);
	});
});

describe("auto-wake re-apply while hibernating", () => {
	function queue(jobs: { action: string; status: "queued" | "running" }[]) {
		return {
			hasPendingJob: (_id: string, actions?: string[]) =>
				Promise.resolve(
					jobs.some((job) => !actions || actions.includes(job.action))
				),
			hasQueuedJob: () =>
				Promise.resolve(jobs.some((job) => job.status === "queued")),
		} as unknown as Pick<JobQueue, "hasPendingJob" | "hasQueuedJob">;
	}

	test("hibernated without jobs re-applies", async () => {
		expect(await needsAutoWakeReapply(queue([]), fakeServer())).toBe(true);
	});

	test("a running hibernate gets one re-apply queued behind it", async () => {
		expect(
			await needsAutoWakeReapply(
				queue([{ action: "hibernate", status: "running" }]),
				fakeServer({ status: "hibernating" })
			)
		).toBe(true);
	});

	test("never behind a queued wake", async () => {
		expect(
			await needsAutoWakeReapply(
				queue([
					{ action: "hibernate", status: "running" },
					{ action: "wake", status: "queued" },
				]),
				fakeServer({ status: "hibernating" })
			)
		).toBe(false);
	});

	test("running servers need no re-apply", async () => {
		expect(
			await needsAutoWakeReapply(queue([]), fakeServer({ status: "active" }))
		).toBe(false);
	});
});
