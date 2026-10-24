import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { resolve } from "node:path";

import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { WakerNode } from "@alchemy/db/models/waker-node.model";
import {
	type GameServerDto,
	STATIC_IP_RESTART_MESSAGE,
	staticIpRestartQueued,
} from "@alchemy/shared/api";
import type { LocationId } from "@alchemy/shared/plans";
import { WAKER_HEADERS, WAKER_STALE_AFTER_MS } from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import mongoose from "mongoose";

import type { HetznerReader } from "../src/lib/hetzner-api";
import {
	AlchemyDriver,
	isRunningNetworkJob,
} from "../src/provisioner/drivers/alchemy";
import type {
	DriverContext,
	DriverServer,
} from "../src/provisioner/drivers/types";
import {
	reassignHibernatedServers,
	registerWakerNode,
} from "../src/routes/waker";
import { CapacityGauge, sumCounts } from "../src/services/capacity-gauge";
import { STATIC_IP_RESTART_REASON } from "../src/services/network";
import {
	effectiveWakerOverrides,
	MAX_IPS_PER_WAKER,
	releaseWakerReservation,
	resetWakerAlerts,
	resolveWakerServerId,
	WAKER_RESERVATION_TTL_MS,
	wakerAssignmentCounts,
	wakerLoads,
} from "../src/services/wakers";
import { createGameServer, createTestApp, createUser } from "./helpers/app";
import { FakeAgent } from "./helpers/fake-agent";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const TOKEN = "w".repeat(40);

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
	resetWakerAlerts();
	if (mongo) {
		await Promise.all([
			ActivityLog.deleteMany({}),
			GameServer.deleteMany({}),
			ProvisionJob.deleteMany({}),
			WakerNode.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;
const errorOf = async (response: Response) =>
	(await json<{ error: { code: string; details?: unknown } }>(response)).error;

/** `count` hibernated auto-wake servers routed to waker `wakerServerId`. */
async function pinServers(
	wakerServerId: string,
	count: number,
	location: LocationId = "fsn1"
): Promise<void> {
	await GameServer.insertMany(
		Array.from({ length: count }, (_, i) => ({
			autoWake: { enabled: true },
			desiredState: "hibernated",
			gameId: "minecraft-java",
			ipv4: `203.0.113.${i + 1}`,
			location,
			name: `Pinned ${i}`,
			planId: "ember",
			slug: `mc-${wakerServerId}-${i}-${Math.random().toString(36).slice(2, 8)}`,
			status: "hibernated",
			userId: new mongoose.Types.ObjectId().toString(),
			wakerServerId,
		}))
	);
}

const freshNode = (location: LocationId, hetznerServerId: string) =>
	WakerNode.create({ hetznerServerId, lastSeenAt: new Date(), location });

describe("A. waker sharding: least-loaded waker of the zone", () => {
	itMongo("19 servers on waker A and an empty B resolve to B", async () => {
		await freshNode("fsn1", "1001");
		await freshNode("nbg1", "1002");
		await pinServers("1001", 19);
		const config = { wakerServerIds: {}, wakerToken: TOKEN };
		expect(await resolveWakerServerId(config, "fsn1")).toBe("1002");
		// Below the cap the location's own waker wins a tie.
		await GameServer.deleteMany({}).exec();
		expect(await resolveWakerServerId(config, "fsn1")).toBe("1001");
		expect(await resolveWakerServerId(config, "nbg1")).toBe("1002");
	});

	itMongo(
		"the least-loaded waker wins, the server itself is not counted",
		async () => {
			await freshNode("fsn1", "1001");
			await freshNode("nbg1", "1002");
			await pinServers("1001", 5);
			await pinServers("1002", 3, "nbg1");
			const config = { wakerServerIds: {}, wakerToken: TOKEN };
			expect(await resolveWakerServerId(config, "fsn1")).toBe("1002");
			await pinServers("1002", MAX_IPS_PER_WAKER - 3, "nbg1");
			await GameServer.deleteMany({ wakerServerId: "1001" }).exec();
			await pinServers("1001", MAX_IPS_PER_WAKER);
			// A full waker re-hibernating one of its own servers keeps it.
			const own = await GameServer.findOne({ wakerServerId: "1001" }).exec();
			expect(
				await resolveWakerServerId(config, "fsn1", new Date(), {
					serverId: own?._id.toString() ?? null,
				})
			).toBe("1001");
		}
	);

	itMongo("every waker full: null and one operator alert", async () => {
		await freshNode("fsn1", "1001");
		await freshNode("nbg1", "1002");
		await pinServers("1001", MAX_IPS_PER_WAKER);
		await pinServers("1002", MAX_IPS_PER_WAKER, "nbg1");
		const alerts: { wakers: unknown[]; zone: string }[] = [];
		const onFull = (info: { wakers: unknown[]; zone: string }) =>
			alerts.push(info);
		const config = { wakerServerIds: {}, wakerToken: TOKEN };
		expect(
			await resolveWakerServerId(config, "fsn1", new Date(), { onFull })
		).toBeNull();
		expect(
			await resolveWakerServerId(config, "nbg1", new Date(), { onFull })
		).toBeNull();
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({
			wakers: [
				{ assigned: MAX_IPS_PER_WAKER, serverId: "1001" },
				{ assigned: MAX_IPS_PER_WAKER, serverId: "1002" },
			],
			zone: "eu-central",
		});
	});

	itMongo("overrides come first; a stale override is ignored", async () => {
		const config = { wakerServerIds: { fsn1: "1001" }, wakerToken: TOKEN };
		expect(await resolveWakerServerId(config, "fsn1")).toBe("1001");
		// The CustomerBase waker registered another id for fsn1.
		await freshNode("fsn1", "2001");
		expect(await resolveWakerServerId(config, "fsn1")).toBe("2001");
		expect(
			effectiveWakerOverrides({ fsn1: "1001", nbg1: "1002" }, [
				{ hetznerServerId: "2001", location: "fsn1" },
			])
		).toEqual({});
		// An override naming a registered waker of the zone stays.
		expect(
			effectiveWakerOverrides({ nbg1: "2001" }, [
				{ hetznerServerId: "2001", location: "fsn1" },
			])
		).toEqual({ nbg1: "2001" });
		// Another zone's nodes do not make an override stale.
		expect(
			effectiveWakerOverrides({ ash: "1003" }, [
				{ hetznerServerId: "2001", location: "fsn1" },
			])
		).toEqual({ ash: "1003" });
	});

	itMongo("the capacity gauge lists the load per waker", async () => {
		await freshNode("fsn1", "1001");
		await freshNode("nbg1", "1002");
		await pinServers("1001", 4);
		const loads = await wakerLoads({ wakerServerIds: {}, wakerToken: TOKEN });
		expect(loads).toEqual([
			{
				assigned: 4,
				location: "fsn1",
				max: MAX_IPS_PER_WAKER,
				override: false,
				serverId: "1001",
				zone: "eu-central",
			},
			{
				assigned: 0,
				location: "nbg1",
				max: MAX_IPS_PER_WAKER,
				override: false,
				serverId: "1002",
				zone: "eu-central",
			},
		]);
		const gauge = new CapacityGauge({
			config: { adminEmails: new Set<string>(), hetznerLimits: {} },
			email: null,
			reader: null,
			wakers: () => wakerLoads({ wakerServerIds: {}, wakerToken: TOKEN }),
		});
		expect((await gauge.gauge()).wakers?.map((w) => w.assigned)).toEqual([
			4, 0,
		]);
	});
});

describe("B. migration: re-hibernate servers pinned to old waker ids", () => {
	itMongo(
		"a stale WAKER_SERVER_IDS entry no longer blocks the zone pass",
		async () => {
			const t = createTestApp({
				config: { wakerServerIds: { nbg1: "1" }, wakerToken: TOKEN },
			});
			// Pinned to the old Platform-project waker (id 1).
			await pinServers("1", 2);
			await freshNode("nbg1", "3001");
			expect(await reassignHibernatedServers(t.deps, "nbg1", "3001")).toBe(2);
			const jobs = await ProvisionJob.find({ action: "hibernate" }).lean();
			expect(jobs).toHaveLength(2);
			expect(jobs[0]?.context).toMatchObject({ reason: "waker_replaced" });
		}
	);

	itMongo(
		"never queues more servers than the live wakers can take",
		async () => {
			const t = createTestApp({ config: { wakerToken: TOKEN } });
			await freshNode("nbg1", "3001");
			await pinServers("3001", MAX_IPS_PER_WAKER - 1, "nbg1");
			await pinServers("1", 3);
			expect(await reassignHibernatedServers(t.deps, "nbg1", "3001")).toBe(1);
			await ProvisionJob.deleteMany({}).exec();
			await pinServers("3001", 1, "hel1");
			expect(await reassignHibernatedServers(t.deps, "nbg1", "3001")).toBe(0);
		}
	);
});

/** `count` servers whose hibernate is in flight (no waker stored yet). */
async function hibernatingServers(
	count: number,
	location: LocationId = "fsn1"
): Promise<string[]> {
	const docs = await GameServer.insertMany(
		Array.from({ length: count }, (_, i) => ({
			autoWake: { enabled: true },
			desiredState: "hibernated",
			gameId: "minecraft-java",
			ipv4: `198.51.100.${i + 1}`,
			location,
			name: `Hibernating ${i}`,
			planId: "ember",
			slug: `mc-hib-${i}-${Math.random().toString(36).slice(2, 8)}`,
			status: "hibernating",
			userId: new mongoose.Types.ObjectId().toString(),
			wakerServerId: null,
		}))
	);
	return docs.map((doc) => doc._id.toString());
}

describe("A2. concurrent hibernates reserve their waker", () => {
	itMongo(
		"4 concurrent resolutions against a waker at 17 pick it once",
		async () => {
			await freshNode("fsn1", "1001");
			await freshNode("nbg1", "1002");
			await pinServers("1001", MAX_IPS_PER_WAKER - 1);
			await pinServers("1002", MAX_IPS_PER_WAKER, "nbg1");
			const ids = await hibernatingServers(4);
			const config = { wakerServerIds: {}, wakerToken: TOKEN };
			const picks = await Promise.all(
				ids.map((serverId) =>
					resolveWakerServerId(config, "fsn1", new Date(), { serverId })
				)
			);
			expect(picks.filter((pick) => pick === "1001")).toHaveLength(1);
			expect(picks.filter((pick) => pick === null)).toHaveLength(3);
			const counts = await wakerAssignmentCounts(["1001", "1002"]);
			expect(counts.get("1001")).toBe(MAX_IPS_PER_WAKER);
			// The job ended: the slot is free again (a failure stored nothing).
			const winner = ids[picks.indexOf("1001")] ?? "";
			await releaseWakerReservation(winner);
			expect((await wakerAssignmentCounts(["1001"])).get("1001")).toBe(
				MAX_IPS_PER_WAKER - 1
			);
		}
	);

	itMongo("concurrent resolutions spread over the zone's wakers", async () => {
		await freshNode("fsn1", "1001");
		await freshNode("nbg1", "1002");
		const ids = await hibernatingServers(MAX_IPS_PER_WAKER * 2 + 3);
		const config = { wakerServerIds: {}, wakerToken: TOKEN };
		const picks = await Promise.all(
			ids.map((serverId) =>
				resolveWakerServerId(config, "fsn1", new Date(), { serverId })
			)
		);
		expect(picks.filter((pick) => pick === "1001")).toHaveLength(
			MAX_IPS_PER_WAKER
		);
		expect(picks.filter((pick) => pick === "1002")).toHaveLength(
			MAX_IPS_PER_WAKER
		);
		expect(picks.filter((pick) => pick === null)).toHaveLength(3);
	});

	itMongo(
		"reservations of other API instances count until they expire",
		async () => {
			const [inFlight] = await hibernatingServers(1);
			const now = new Date();
			await GameServer.updateOne(
				{ _id: inFlight },
				{ $set: { wakerReservedAt: now, wakerReservedId: "1001" } }
			).exec();
			expect(
				(await wakerAssignmentCounts(["1001"], null, now)).get("1001")
			).toBe(1);
			const later = new Date(now.getTime() + WAKER_RESERVATION_TTL_MS + 1000);
			expect(
				(await wakerAssignmentCounts(["1001"], null, later)).get("1001")
			).toBe(0);
			// A re-hibernate counts against its old and its new waker once each.
			await GameServer.updateOne(
				{ _id: inFlight },
				{ $set: { wakerServerId: "1002" } }
			).exec();
			const both = await wakerAssignmentCounts(["1001", "1002"], null, now);
			expect([both.get("1001"), both.get("1002")]).toEqual([1, 1]);
		}
	);
});

describe("B2. a WAKER_SERVER_IDS entry of a location without a new waker", () => {
	itMongo(
		"is stale once the zone has another fresh waker; its servers move",
		async () => {
			const config = { wakerServerIds: { nbg1: "4002" }, wakerToken: TOKEN };
			await freshNode("fsn1", "4001");
			expect(await resolveWakerServerId(config, "nbg1")).toBe("4001");
			expect(await resolveWakerServerId(config, "fsn1")).toBe("4001");
			expect((await wakerLoads(config)).map((w) => w.serverId)).toEqual([
				"4001",
			]);
			await pinServers("4002", 2, "nbg1");
			const t = createTestApp({ config });
			expect(await reassignHibernatedServers(t.deps, "fsn1", "4001")).toBe(2);
		}
	);
});

const wakerHeaders = (location: LocationId, serverId: string) => ({
	authorization: `Bearer ${wakerNodeToken(TOKEN, location, serverId)}`,
	[WAKER_HEADERS.location]: location,
	[WAKER_HEADERS.serverId]: serverId,
	[WAKER_HEADERS.version]: "test",
});

describe("B3. two wakers of one location during the migration overlap", () => {
	itMongo("a fresh registration is not overwritten by another id", async () => {
		expect(await registerWakerNode("fsn1", "6001", "", "v")).toEqual({
			conflict: false,
			previous: null,
		});
		const other = await registerWakerNode("fsn1", "6002", "", "v");
		expect(other.conflict).toBe(true);
		expect(other.previous?.hetznerServerId).toBe("6001");
		const same = await registerWakerNode("fsn1", "6001", "", "v");
		expect(same.conflict).toBe(false);
		expect(same.previous?.hetznerServerId).toBe("6001");
		// The old waker stopped calling: the new one takes over.
		const later = new Date(Date.now() + WAKER_STALE_AFTER_MS + 1000);
		const takeover = await registerWakerNode("fsn1", "6002", "", "v", later);
		expect(takeover.conflict).toBe(false);
		expect(takeover.previous?.hetznerServerId).toBe("6001");
		const node = await WakerNode.findOne({ location: "fsn1" }).lean().exec();
		expect(node?.hetznerServerId).toBe("6002");
	});

	itMongo(
		"alternating heartbeats keep the node and queue one pass",
		async () => {
			const t = createTestApp({ config: { wakerToken: TOKEN } });
			await pinServers("1", 2);
			for (const serverId of ["6001", "6002", "6001", "6002", "6001"]) {
				const response = await t.request(
					null,
					"GET",
					"/internal/waker/v1/assignments",
					undefined,
					wakerHeaders("fsn1", serverId)
				);
				expect(response.status).toBe(200);
			}
			// Passes run in the background.
			for (let i = 0; i < 50; i += 1) {
				if ((await ProvisionJob.countDocuments({}).exec()) >= 2) {
					break;
				}
				await Bun.sleep(20);
			}
			await Bun.sleep(50);
			const node = await WakerNode.findOne({ location: "fsn1" }).lean().exec();
			expect(node?.hetznerServerId).toBe("6001");
			const jobs = await ProvisionJob.find({ action: "hibernate" })
				.lean()
				.exec();
			expect(jobs).toHaveLength(2);
			expect(
				jobs.map(
					(job) =>
						(job.context as { wakerServerId?: string } | null)?.wakerServerId
				)
			).toEqual(["6001", "6001"]);
		}
	);
});

const driverServer = (fields: Partial<DriverServer> = {}): DriverServer =>
	({
		_id: { toString: () => "507f1f77bcf86cd799439011" },
		agent: { features: [] },
		autoWake: { enabled: true },
		desiredState: "running",
		extraPorts: [],
		gameId: "minecraft-java",
		hetzner: {},
		location: "fsn1",
		planId: "ember",
		slug: "mc-abc123",
		status: "active",
		trial: null,
		...fields,
	}) as unknown as DriverServer;

const ctx = (fields: Partial<DriverContext> = {}): DriverContext =>
	({
		action: "redeploy",
		agentToken: "t".repeat(43),
		log: () => undefined,
		scope: null,
		server: driverServer(),
		signal: new AbortController().signal,
		updateServer: () => Promise.resolve(),
		waitForAgent: () => Promise.resolve(true),
		...fields,
	}) as DriverContext;

const driver = () =>
	new AlchemyDriver({
		controlPlaneUrl: "https://api.test",
		dnsZone: null,
		hcloudToken: "x",
		repoRoot: REPO_ROOT,
		sshKeys: null,
	});

describe("C. network jobs never replace a running VM", () => {
	test("a running network job passes GS_NETWORK_ONLY and keeps the deployed IP", () => {
		const running = ctx({
			scope: "network",
			server: driverServer({
				hetzner: { floatingIpId: "55" } as DriverServer["hetzner"],
				staticIp: false,
			}),
		});
		expect(isRunningNetworkJob(running)).toBe(true);
		const { env } = driver().command(running);
		expect(env.GS_NETWORK_ONLY).toBe("true");
		// The add-on is off, but the Floating IP is still deployed.
		expect(env.GS_STABLE_IP).toBe("true");

		const noIp = driver().command(
			ctx({ scope: "network", server: driverServer({ staticIp: true }) })
		).env;
		expect(noIp.GS_NETWORK_ONLY).toBe("true");
		expect(noIp.GS_STABLE_IP).toBe("false");
	});

	test("full jobs and hibernated network jobs follow the Static IP setting", () => {
		const full = driver().command(
			ctx({ server: driverServer({ hetzner: {} as never, staticIp: true }) })
		).env;
		expect(full.GS_NETWORK_ONLY).toBeUndefined();
		expect(full.GS_STABLE_IP).toBe("true");
		const sleeping = ctx({
			scope: "network",
			server: driverServer({
				desiredState: "hibernated",
				hetzner: { floatingIpId: "55" } as DriverServer["hetzner"],
				staticIp: false,
				status: "hibernated",
			}),
		});
		expect(isRunningNetworkJob(sleeping)).toBe(false);
		const { env } = driver().command(sleeping);
		expect(env.GS_NETWORK_ONLY).toBeUndefined();
		expect(env.GS_STABLE_IP).toBe("false");
	});
});

describe("C. Static IP changes restart a running server", () => {
	itMongo("turning it on queues hibernate then wake and says so", async () => {
		const { request } = createTestApp();
		const owner = await createUser("ip-running");
		const server = await createGameServer(owner.id, {
			autoWake: { enabled: false },
			staticIp: false,
		});
		const id = server._id.toString();
		// A queued network redeploy is superseded by the restart.
		await ProvisionJob.create({
			action: "redeploy",
			scope: "network",
			serverId: server._id,
			status: "queued",
		});
		const response = await request(owner, "PATCH", `/api/servers/${id}`, {
			staticIp: true,
		});
		expect(response.status).toBe(200);
		const dto = await json<GameServerDto>(response);
		expect(dto.staticIp).toBe(true);
		expect(dto.statusMessage).toBe(STATIC_IP_RESTART_MESSAGE);
		expect(staticIpRestartQueued(dto)).toBe(true);
		const jobs = await ProvisionJob.find({
			serverId: server._id,
			status: "queued",
		})
			.sort({ createdAt: 1 })
			.lean();
		expect(jobs.map((job) => job.action)).toEqual(["hibernate", "wake"]);
		expect(jobs[0]?.context).toMatchObject({
			reason: STATIC_IP_RESTART_REASON,
		});
		const activity = await ActivityLog.findOne({
			serverId: server._id,
			type: "server.static_ip_enabled",
		}).lean();
		expect(activity?.message).toContain("restarts");
		const fresh = await GameServer.findById(server._id).lean();
		expect(fresh?.desiredState).toBe("running");
	});

	itMongo("a hibernated server only gets a network redeploy", async () => {
		const { request } = createTestApp();
		const owner = await createUser("ip-sleeping");
		const server = await createGameServer(owner.id, {
			desiredState: "hibernated",
			staticIp: true,
			status: "hibernated",
		});
		const dto = await json<GameServerDto>(
			await request(owner, "PATCH", `/api/servers/${server._id.toString()}`, {
				staticIp: false,
			})
		);
		expect(staticIpRestartQueued(dto)).toBe(false);
		const jobs = await ProvisionJob.find({ serverId: server._id }).lean();
		expect(jobs.map((job) => [job.action, job.scope])).toEqual([
			["redeploy", "network"],
		]);
	});
});

describe("D. Firewall capacity and the account-wide gauge", () => {
	itMongo(
		"the first extra ports need a Firewall below the refuse ratio",
		async () => {
			// One shared game Firewall is in use (estimate); the limit is 2.
			const { request } = createTestApp({
				config: { hetznerLimits: { firewalls: 2 } },
			});
			const owner = await createUser("ports");
			const server = await createGameServer(owner.id);
			const id = server._id.toString();
			const ports = {
				extraPorts: [{ label: "Map", port: 8123, protocol: "tcp" }],
			};
			const refused = await request(
				owner,
				"PATCH",
				`/api/servers/${id}`,
				ports
			);
			expect(refused.status).toBe(409);
			expect(await errorOf(refused)).toMatchObject({
				code: "capacity_unavailable",
				details: { reason: "account_limit" },
			});

			const roomy = createTestApp({
				config: { hetznerLimits: { firewalls: 20 } },
			});
			expect(
				(await roomy.request(owner, "PATCH", `/api/servers/${id}`, ports))
					.status
			).toBe(200);
			// Changing an existing list adds no Firewall, even at the limit.
			const changed = await request(owner, "PATCH", `/api/servers/${id}`, {
				extraPorts: [{ label: "Map", port: 8124, protocol: "tcp" }],
			});
			expect(changed.status).toBe(200);
		}
	);

	test("the gauge adds the platform project's usage", async () => {
		const reader = (counts: Record<string, number>): HetznerReader => ({
			count: (path) => Promise.resolve(counts[path] ?? 0),
			get: () => Promise.resolve({}),
			list: () => Promise.resolve([{ size: counts.volumeGb ?? 0 }]),
		});
		const gauge = new CapacityGauge({
			config: {
				adminEmails: new Set<string>(),
				hetznerLimits: { firewalls: 20 },
			},
			email: null,
			platformReader: reader({ "/firewalls": 3, "/servers": 1, volumeGb: 10 }),
			reader: reader({ "/firewalls": 15, "/servers": 7, volumeGb: 40 }),
		});
		const result = await gauge.gauge();
		const used = Object.fromEntries(
			result.resources.map((entry) => [entry.resource, entry.used])
		);
		expect(used.firewalls).toBe(18);
		expect(used.servers).toBe(8);
		expect(used.volumes).toBe(2);
		expect(used.volume_gb).toBe(50);
		expect(
			result.resources.find((entry) => entry.resource === "firewalls")?.level
		).toBe("refuse");
		expect(await gauge.blockingNeeded({ firewalls: 1 })).toBe("firewalls");
		const one = {
			firewalls: 1,
			floating_ips: 0,
			primary_ips: 1,
			servers: 1,
			volume_gb: 5,
			volumes: 1,
		};
		expect(sumCounts(one, one).volume_gb).toBe(10);
	});
});

describe("EULA gate on world changes", () => {
	itMongo("activate, reset and import need the EULA accepted", async () => {
		const { deps, request } = createTestApp();
		const owner = await createUser("world-eula");
		const server = await createGameServer(owner.id);
		await GameServer.updateOne({ _id: server._id }, { $unset: { eula: "" } });
		const id = server._id.toString();
		const agent = new FakeAgent(deps.hub, id, {
			features: ["worlds"],
			handlers: {
				"world.activate": () => {
					throw new Error("must not be called");
				},
			},
		});
		await agent.connect();
		const routes: [string, unknown][] = [
			["activate", { backup: false, name: "lobby" }],
			["reset", { backup: false }],
			["import", { activate: false, backup: false, name: "x", path: "x.zip" }],
		];
		for (const [route, body] of routes) {
			const response = await request(
				owner,
				"POST",
				`/api/servers/${id}/worlds/${route}`,
				body
			);
			expect(response.status).toBe(409);
			expect((await errorOf(response)).code).toBe("eula_required");
		}
		expect(agent.calls.some((call) => call.method.startsWith("world."))).toBe(
			false
		);
	});
});
