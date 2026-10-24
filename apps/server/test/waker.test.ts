import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { WakerNode } from "@alchemy/db/models/waker-node.model";
import {
	WAKE_REQUESTS_PER_MINUTE,
	WAKER_ASSIGNMENTS_PATH,
	WAKER_HEADERS,
	WAKER_STALE_AFTER_MS,
	WAKER_WAKE_PATH,
	type WakerAssignmentsResponse,
} from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import { AlchemyDriver } from "../src/provisioner/drivers/alchemy";
import type {
	DriverContext,
	DriverServer,
} from "../src/provisioner/drivers/types";
import { v2SuccessFields } from "../src/provisioner/worker";
import {
	handleWakeRequest,
	reassignHibernatedServers,
	WakerHeadersSchema,
	wakerTokenMatches,
} from "../src/routes/waker";
import { resolveWakerServerId, wakerLocations } from "../src/services/wakers";
import { createGameServer, createTestApp } from "./helpers/app";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";

let mongo: TestMongo | null = null;

beforeAll(async () => {
	mongo = await startTestMongo();
	if (mongo) {
		await createDb({ DATABASE_URL: mongo.uri });
		await syncIndexes();
	}
}, 300_000);

afterAll(async () => {
	if (mongo) {
		await closeDb();
		await mongo.stop();
	}
});

beforeEach(async () => {
	if (mongo) {
		await Promise.all([
			GameServer.deleteMany({}),
			ProvisionJob.deleteMany({}),
			ActivityLog.deleteMany({}),
			WakerNode.deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const TOKEN = "w".repeat(40);
const wakerHeaders = (overrides: Record<string, string> = {}) => {
	const headers: Record<string, string> = {
		[WAKER_HEADERS.location]: "fsn1",
		[WAKER_HEADERS.serverId]: "4242",
		[WAKER_HEADERS.version]: "test",
		...overrides,
	};
	const location = headers[WAKER_HEADERS.location] ?? "";
	const serverId = headers[WAKER_HEADERS.serverId] ?? "";
	return {
		authorization: `Bearer ${wakerNodeToken(TOKEN, location, serverId)}`,
		...headers,
	};
};

const hibernated = (fields: Record<string, unknown> = {}) =>
	createGameServer("owner", {
		desiredState: "hibernated",
		ipv4: "203.0.113.10",
		status: "hibernated",
		wakerServerId: "4242",
		...fields,
	});

describe("waker token", () => {
	test("constant-time comparison", () => {
		expect(wakerTokenMatches(TOKEN, TOKEN)).toBe(true);
		expect(wakerTokenMatches(`${TOKEN}x`, TOKEN)).toBe(false);
		expect(wakerTokenMatches("short", TOKEN)).toBe(false);
		expect(wakerTokenMatches(undefined, TOKEN)).toBe(false);
	});

	test("node tokens are bound to location and server id", () => {
		const token = wakerNodeToken(TOKEN, "fsn1", "4242");
		expect(token).toHaveLength(43);
		expect(token).toBe(wakerNodeToken(TOKEN, "fsn1", "4242"));
		expect(token).not.toBe(wakerNodeToken(TOKEN, "nbg1", "4242"));
		expect(token).not.toBe(wakerNodeToken(TOKEN, "fsn1", "4243"));
		expect(token).not.toBe(wakerNodeToken("x".repeat(40), "fsn1", "4242"));
	});

	test("headers require a positive Hetzner server id", () => {
		const parse = (serverId: string | undefined) =>
			WakerHeadersSchema.safeParse({ location: "fsn1", serverId }).success;
		expect(parse("4242")).toBe(true);
		expect(parse("0")).toBe(false);
		expect(parse("0042")).toBe(false);
		expect(parse("")).toBe(false);
		expect(parse(undefined)).toBe(false);
	});
});

describe("waker routes (mongo)", () => {
	itMongo(
		"auth: 503 unconfigured, 401 wrong token, 400 bad headers",
		async () => {
			const off = createTestApp();
			expect(
				(
					await off.request(
						null,
						"GET",
						WAKER_ASSIGNMENTS_PATH,
						undefined,
						wakerHeaders()
					)
				).status
			).toBe(503);
			const t = createTestApp({ config: { wakerToken: TOKEN } });
			expect(
				(
					await t.request(null, "GET", WAKER_ASSIGNMENTS_PATH, undefined, {
						...wakerHeaders(),
						authorization: "Bearer nope",
					})
				).status
			).toBe(401);
			expect(
				(
					await t.request(
						null,
						"GET",
						WAKER_ASSIGNMENTS_PATH,
						undefined,
						wakerHeaders({ [WAKER_HEADERS.location]: "mars" })
					)
				).status
			).toBe(400);
			// The shared master token itself is no longer accepted.
			expect(
				(
					await t.request(null, "GET", WAKER_ASSIGNMENTS_PATH, undefined, {
						...wakerHeaders(),
						authorization: `Bearer ${TOKEN}`,
					})
				).status
			).toBe(401);
			// A token bound to one identity cannot claim another.
			expect(
				(
					await t.request(null, "GET", WAKER_ASSIGNMENTS_PATH, undefined, {
						...wakerHeaders({ [WAKER_HEADERS.serverId]: "1" }),
						authorization: wakerHeaders().authorization,
					})
				).status
			).toBe(401);
			// An unknown ("0") id never registers a node.
			expect(
				(
					await t.request(
						null,
						"GET",
						WAKER_ASSIGNMENTS_PATH,
						undefined,
						wakerHeaders({ [WAKER_HEADERS.serverId]: "0" })
					)
				).status
			).toBe(400);
			expect(await WakerNode.countDocuments({}).exec()).toBe(0);
		}
	);

	itMongo(
		"assignments: own network zone + waker, state mapping, node upsert",
		async () => {
			const t = createTestApp({ config: { wakerToken: TOKEN } });
			await hibernated({ name: "Sleepy", variables: { MAX_PLAYERS: "8" } });
			await hibernated({
				autoWake: { enabled: false },
				ipv4: "203.0.113.11",
			});
			await hibernated({ ipv4: "203.0.113.12", status: "waking" });
			await hibernated({ ipv4: "203.0.113.13", wakerServerId: "999" });
			await hibernated({ ipv4: "203.0.113.14", location: "nbg1" });
			await createGameServer("owner", {
				ipv4: "203.0.113.15",
				status: "active",
			});
			const res = await t.request(
				null,
				"GET",
				WAKER_ASSIGNMENTS_PATH,
				undefined,
				wakerHeaders()
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as WakerAssignmentsResponse;
			const byIp = Object.fromEntries(body.assignments.map((a) => [a.ip, a]));
			// v5 H5: the waker also serves its zone's other locations (nbg1).
			expect(Object.keys(byIp).sort()).toEqual([
				"203.0.113.10",
				"203.0.113.11",
				"203.0.113.12",
				"203.0.113.14",
			]);
			expect(byIp["203.0.113.10"]).toMatchObject({
				gameId: "minecraft-java",
				maxPlayers: 8,
				name: "Sleepy",
				ports: [{ port: 25_565, protocol: "tcp" }],
				state: "hibernated",
			});
			expect(byIp["203.0.113.11"]?.state).toBe("disabled");
			expect(byIp["203.0.113.12"]?.state).toBe("waking");
			const node = await WakerNode.findOne({ location: "fsn1" }).lean().exec();
			expect(node?.hetznerServerId).toBe("4242");
			expect(node?.version).toBe("test");
			expect(
				await wakerLocations({ wakerServerIds: {}, wakerToken: TOKEN })
				// v5 H5: one waker serves its whole network zone (eu-central).
			).toEqual(["fsn1", "hel1", "nbg1"]);
		}
	);

	itMongo("wake is idempotent: queued once, then already_waking", async () => {
		const t = createTestApp({ config: { wakerToken: TOKEN } });
		const server = await hibernated();
		const wake = (ip = "203.0.113.10") =>
			t.request(
				null,
				"POST",
				WAKER_WAKE_PATH,
				{
					gameId: "minecraft-java",
					ip,
					reason: "minecraft_login",
					username: "Steve",
				},
				wakerHeaders()
			);
		expect(await (await wake()).json()).toEqual({ status: "queued" });
		expect(await (await wake()).json()).toEqual({ status: "already_waking" });
		expect(
			await ProvisionJob.countDocuments({
				action: "wake",
				serverId: server._id,
			}).exec()
		).toBe(1);
		const activity = await ActivityLog.findOne({
			type: "server.autowake",
		}).exec();
		expect(activity?.message).toBe(
			"Woken by Steve connecting (minecraft_login)"
		);
		expect(activity?.userId).toBeNull();
		expect(
			((await (await wake("198.51.100.1")).json()) as { status: string }).status
		).toBe("rejected");
	});

	itMongo("gates: running, auto-wake off, billing, rate limit", async () => {
		const t = createTestApp({ config: { wakerToken: TOKEN } });
		const { deps } = t;
		const request = (ip: string) => ({
			gameId: "minecraft-java" as const,
			ip,
			reason: "minecraft_login" as const,
		});
		await createGameServer("owner", { ipv4: "203.0.113.20", status: "active" });
		expect(
			(await handleWakeRequest(deps, "fsn1", "4242", request("203.0.113.20")))
				.status
		).toBe("running");
		await hibernated({ autoWake: { enabled: false }, ipv4: "203.0.113.21" });
		expect(
			(await handleWakeRequest(deps, "fsn1", "4242", request("203.0.113.21")))
				.status
		).toBe("rejected");
		await hibernated({ ipv4: "203.0.113.22", suspendedAt: new Date() });
		expect(
			(await handleWakeRequest(deps, "fsn1", "4242", request("203.0.113.22")))
				.status
		).toBe("rejected");
		const server = await hibernated({ ipv4: "203.0.113.23" });
		for (let i = 0; i < WAKE_REQUESTS_PER_MINUTE; i += 1) {
			expect(
				(await handleWakeRequest(deps, "fsn1", "4242", request("203.0.113.23")))
					.status
			).toBe("queued");
			// Simulate the wake being canceled so the next request is not deduplicated.
			await ProvisionJob.deleteMany({ serverId: server._id }).exec();
			await GameServer.updateOne(
				{ _id: server._id },
				{ $set: { status: "hibernated" } }
			).exec();
		}
		const limited = await handleWakeRequest(
			deps,
			"fsn1",
			"4242",
			request("203.0.113.23")
		);
		expect(limited.status).toBe("rate_limited");
		expect(limited.retryAfterSeconds).toBeGreaterThan(0);
	});

	itMongo("a replaced waker re-points hibernated servers", async () => {
		const t = createTestApp({ config: { wakerToken: TOKEN } });
		const pinned = await hibernated({ wakerServerId: "4242" });
		const busy = await hibernated({
			ipv4: "203.0.113.30",
			wakerServerId: "4242",
		});
		await t.deps.queue.enqueue(busy._id.toString(), "wake");
		const manual = await hibernated({
			autoWake: { enabled: false },
			ipv4: "203.0.113.31",
		});
		// First registration: no previous node, nothing to re-point.
		const first = await t.request(
			null,
			"GET",
			WAKER_ASSIGNMENTS_PATH,
			undefined,
			wakerHeaders()
		);
		expect(first.status).toBe(200);
		expect(
			await ProvisionJob.countDocuments({ action: "hibernate" }).exec()
		).toBe(0);

		// The replacement VM (5000) took over the fsn1 registration.
		await WakerNode.updateOne(
			{ location: "fsn1" },
			{ $set: { hetznerServerId: "5000" } }
		).exec();
		const running = new Set<string>(["eu-central"]);
		expect(
			await reassignHibernatedServers(t.deps, "fsn1", "5000", running)
		).toBe(0);
		expect(await reassignHibernatedServers(t.deps, "fsn1", "5000")).toBe(1);
		const jobs = await ProvisionJob.find({ action: "hibernate" }).lean().exec();
		expect(jobs.map((job) => job.serverId.toString())).toEqual([
			pinned._id.toString(),
		]);
		expect(jobs[0]?.context).toEqual({
			reason: "waker_replaced",
			wakerServerId: "5000",
		});
		expect(
			await ProvisionJob.countDocuments({ serverId: manual._id }).exec()
		).toBe(0);
	});

	itMongo("wakes only servers routed to the calling waker", async () => {
		const t = createTestApp({ config: { wakerToken: TOKEN } });
		await hibernated({ wakerServerId: "999" });
		const response = await handleWakeRequest(t.deps, "fsn1", "4242", {
			gameId: "minecraft-java",
			ip: "203.0.113.10",
			reason: "minecraft_login",
		});
		expect(response.status).toBe("rejected");
		expect(await ProvisionJob.countDocuments({}).exec()).toBe(0);
	});

	itMongo(
		"a shared address resolves to the server routed to the waker",
		async () => {
			const t = createTestApp({ config: { wakerToken: TOKEN } });
			// Created first, so a plain address lookup would find it.
			await createGameServer("owner", { ipv4: "127.0.0.1", status: "active" });
			const sleeping = await hibernated({ ipv4: "127.0.0.1" });
			const response = await handleWakeRequest(t.deps, "fsn1", "4242", {
				gameId: "minecraft-java",
				ip: "127.0.0.1",
				reason: "minecraft_login",
			});
			expect(response.status).toBe("queued");
			expect(
				await ProvisionJob.countDocuments({
					action: "wake",
					serverId: sleeping._id,
				}).exec()
			).toBe(1);
		}
	);

	itMongo("waker id resolution: override, fresh node, stale node", async () => {
		const config = { wakerServerIds: {}, wakerToken: TOKEN };
		expect(await resolveWakerServerId(config, "fsn1")).toBeNull();
		await WakerNode.create({
			hetznerServerId: "777",
			lastSeenAt: new Date(),
			location: "fsn1",
		});
		expect(await resolveWakerServerId(config, "fsn1")).toBe("777");
		await WakerNode.updateOne(
			{ location: "fsn1" },
			{
				$set: {
					lastSeenAt: new Date(Date.now() - WAKER_STALE_AFTER_MS - 1000),
				},
			}
		).exec();
		expect(await resolveWakerServerId(config, "fsn1")).toBeNull();
		expect(
			await resolveWakerServerId(
				{ ...config, wakerServerIds: { fsn1: "1" } },
				"fsn1"
			)
		).toBe("1");
		expect(
			await resolveWakerServerId({ ...config, wakerToken: null }, "fsn1")
		).toBeNull();
	});
});

describe("provisioner waker wiring", () => {
	const server = (autoWake: boolean) =>
		({
			_id: { toString: () => "507f1f77bcf86cd799439011" },
			autoWake: { enabled: autoWake },
			gameId: "minecraft-java",
			hetzner: { volumeGb: 40 },
			location: "fsn1",
			planId: "ember",
			slug: "mc-abc123",
		}) as unknown as DriverServer;
	const ctx = (action: DriverContext["action"], autoWake = true) =>
		({
			action,
			agentToken: "t".repeat(43),
			server: server(autoWake),
		}) as DriverContext;
	const driver = new AlchemyDriver({
		controlPlaneUrl: "https://api.test",
		dnsZone: null,
		hcloudToken: "x",
		repoRoot: "/tmp",
		resolveWakerServerId: () => Promise.resolve("4242"),
		sshKeys: null,
	});

	test("GS_WAKER_SERVER_ID only for hibernations with auto-wake", async () => {
		expect(await driver.wakerFor(ctx("hibernate"))).toBe("4242");
		expect(await driver.wakerFor(ctx("hibernate", false))).toBeNull();
		expect(await driver.wakerFor(ctx("wake"))).toBeNull();
		expect(driver.stackEnv(ctx("hibernate"), "4242").GS_WAKER_SERVER_ID).toBe(
			"4242"
		);
		expect(
			driver.stackEnv(ctx("wake"), "4242").GS_WAKER_SERVER_ID
		).toBeUndefined();
		const noIp = new AlchemyDriver({
			controlPlaneUrl: "https://api.test",
			dnsZone: null,
			hcloudToken: "x",
			repoRoot: "/tmp",
			resolveWakerServerId: () => Promise.resolve("4242"),
			sshKeys: null,
			stableIp: false,
		});
		expect(await noIp.wakerFor(ctx("hibernate"))).toBeNull();
	});

	test("job success records the waker and ends plan changes", () => {
		expect(
			v2SuccessFields(
				{ action: "hibernate", context: null },
				{ wakerServerId: "4242" }
			)
		).toEqual({ pendingPlanId: null, wakerServerId: "4242" });
		expect(v2SuccessFields({ action: "wake", context: null }, {})).toEqual({
			pendingPlanId: null,
			wakerServerId: null,
		});
		// Only the first hibernate of a plan change keeps the marker.
		expect(
			v2SuccessFields(
				{ action: "hibernate", context: { reason: "plan_change" } },
				{}
			)
		).toEqual({ wakerServerId: null });
		expect(
			v2SuccessFields(
				{ action: "wake", context: { final: true, reason: "plan_change" } },
				{}
			)
		).toEqual({ pendingPlanId: null, wakerServerId: null });
	});
});
