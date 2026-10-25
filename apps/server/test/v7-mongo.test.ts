import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { CrashIncident } from "@alchemy/db/models/crash-incident.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { NotificationChannel } from "@alchemy/db/models/notification-channel.model";
import { NotificationOutbox } from "@alchemy/db/models/notification-outbox.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { WakerNode } from "@alchemy/db/models/waker-node.model";
import type { GameServerDto } from "@alchemy/shared/api";
import {
	type CrashIncidentsResponse,
	MAX_CRASH_INCIDENTS_PER_SERVER,
} from "@alchemy/shared/crashes";
import type { FsSearchResult } from "@alchemy/shared/file-search";
import { HOST_KEY_MISMATCH_CODE } from "@alchemy/shared/fleet";
import {
	WAKER_API_PREFIX,
	WAKER_HEADERS,
	WAKER_TOKEN_STALE_HEADER,
} from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import mongoose from "mongoose";

import {
	NOTIFICATION_BOX_PURPOSE,
	resealNotificationChannels,
} from "../src/cli/rotate-platform-secret";
import { SecretBox } from "../src/lib/secret-box";
import { Notifier } from "../src/notifications/notifier";
import {
	resetCounters,
	wakerAuthPrevious,
} from "../src/observability/counters";
import { JobQueue } from "../src/provisioner/queue";
import {
	type HostKeyMismatchInfo,
	ProvisionerWorker,
} from "../src/provisioner/worker";
import { ServerBus } from "../src/realtime/bus";
import { recordCrashIncident } from "../src/services/crash-incidents";
import { MaintenanceLoop } from "../src/services/maintenance";
import { ServerStore } from "../src/services/server-store";
import {
	createGameServer,
	createTestApp,
	createUser,
	type TestUser,
} from "./helpers/app";
import { FakeAgent } from "./helpers/fake-agent";
import { mongoTest, startTestMongo, type TestMongo } from "./helpers/mongo";
import { waitFor } from "./helpers/wait";

/** v7 server features against MongoDB: crashes, file search, rotation, L5, L14. */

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
			ServerMember.deleteMany({}),
			CrashIncident.deleteMany({}),
			ActivityLog.deleteMany({}),
			ProvisionJob.deleteMany({}),
			NotificationChannel.deleteMany({}),
			NotificationOutbox.deleteMany({}),
			WakerNode.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;

async function member(
	serverId: mongoose.Types.ObjectId,
	name: string,
	permissions: string[]
): Promise<TestUser> {
	const user = await createUser(name);
	await ServerMember.create({
		invitedBy: "owner",
		permissions,
		serverId,
		userId: user.id,
	});
	return user;
}

const RCON_SECRET = "hunter2-very-secret";
const OOM_LINES = [
	"[12:00:01] [Server thread/INFO]: Preparing spawn area",
	`rcon.password=${RCON_SECRET}`,
	`[12:00:02] [RCON]: using ${RCON_SECRET} for listener`,
	"Exception in thread main java.lang.OutOfMemoryError: Java heap space",
];

describe("v7 P1: crash incidents", () => {
	itMongo(
		"a crash is stored redacted, folded into a loop, and served",
		async () => {
			const t = createTestApp();
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id, {
				// TF2: the RCON password is a secret variable (scrubbed anywhere).
				gameId: "tf2",
				variables: { SRCDS_RCONPW: RCON_SECRET },
			});
			const serverId = server._id.toString();
			const agent = new FakeAgent(t.deps.hub, serverId, {
				features: ["crash-report"],
			});
			await agent.connect();
			await agent.event({ event: "console", lines: OOM_LINES });
			await agent.event({
				crashReport: {
					excerpt: `---- Minecraft Crash Report ----\nrcon_password: ${RCON_SECRET}\nOut of memory`,
					path: "crash-reports/crash-2026-10-25.txt",
					truncated: true,
				},
				event: "state",
				reason: "Game exited unexpectedly (exit code 137)",
				state: "crashed",
			});
			const incident = await CrashIncident.findOne({}).lean();
			expect(incident?.signatureIds).toEqual(["out-of-memory"]);
			expect(incident?.occurrences).toBe(1);
			expect(incident?.state).toBe("crashed");
			expect(incident?.crashReportPath).toBe(
				"crash-reports/crash-2026-10-25.txt"
			);
			const stored = JSON.stringify(incident);
			expect(stored).not.toContain(RCON_SECRET);
			expect(incident?.consoleTail).toContain("rcon.password=[redacted]");
			expect(incident?.consoleTail).toContain(
				"[12:00:02] [RCON]: using [redacted] for listener"
			);
			expect(incident?.crashReport?.excerpt).toContain(
				"rcon_password: [redacted]"
			);
			expect(incident?.crashReport?.truncated).toBe(true);
			const activity = await ActivityLog.findOne({
				type: "power.crashed",
			}).lean();
			expect(activity?.metadata).toMatchObject({
				incidentId: incident?._id.toString(),
				occurrences: 1,
				signatures: ["out-of-memory"],
			});

			// Three more crashes with the same cause: one crash_loop incident.
			for (let index = 0; index < 3; index += 1) {
				await agent.event({ event: "state", state: "crashed" });
			}
			expect(await CrashIncident.countDocuments()).toBe(1);
			const looped = await CrashIncident.findOne({}).lean();
			expect(looped?.occurrences).toBe(4);
			expect(looped?.state).toBe("crash_loop");

			// Another cause starts a new incident.
			await agent.event({
				event: "console",
				lines: ["**** FAILED TO BIND TO PORT!"],
			});
			await agent.event({ event: "state", state: "crashed" });
			expect(await CrashIncident.countDocuments()).toBe(2);

			const response = await t.request(
				owner,
				"GET",
				`/api/servers/${serverId}/crashes`
			);
			expect(response.status).toBe(200);
			const body = await json<CrashIncidentsResponse>(response);
			expect(body.incidents).toHaveLength(2);
			const [newest, oldest] = body.incidents;
			expect(newest?.signatures.map((match) => match.id)).toEqual([
				"out-of-memory",
				"port-in-use",
			]);
			expect(oldest?.state).toBe("crash_loop");
			expect(oldest?.signatures[0]?.title).toBe("Out of memory");

			// lastCrash: owners and console readers only.
			const dto = await json<GameServerDto>(
				await t.request(owner, "GET", `/api/servers/${serverId}`)
			);
			expect(dto.lastCrash?.id).toBe(newest?.id);
			expect(dto.lastCrash?.titles).toEqual([
				"Out of memory",
				"Port already in use",
			]);
			expect(dto.lastCrash?.action).toBe("plan");
			const reader = await member(server._id, "reader", ["console.read"]);
			const blind = await member(server._id, "blind", ["files.read"]);
			const readerDto = await json<GameServerDto>(
				await t.request(reader, "GET", `/api/servers/${serverId}`)
			);
			expect(readerDto.lastCrash?.id).toBe(newest?.id);
			const blindDto = await json<GameServerDto>(
				await t.request(blind, "GET", `/api/servers/${serverId}`)
			);
			expect(blindDto.lastCrash).toBeUndefined();
			const listed = await json<GameServerDto[]>(
				await t.request(blind, "GET", "/api/servers")
			);
			expect(listed[0]?.lastCrash).toBeUndefined();
			expect(
				(await t.request(blind, "GET", `/api/servers/${serverId}/crashes`))
					.status
			).toBe(403);
			expect(
				(await t.request(reader, "GET", `/api/servers/${serverId}/crashes`))
					.status
			).toBe(200);
		}
	);

	itMongo(
		"older agents: the announced report path, unknown cause",
		async () => {
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id);
			const { incident } = await recordCrashIncident({
				consoleLines: [
					"This crash report has been saved to: /data/./crash-reports/crash-x.txt",
					"something odd",
				],
				server,
			});
			expect(incident.signatureIds).toEqual([]);
			expect(incident.crashReport).toBeNull();
			expect(incident.crashReportPath).toBe("./crash-reports/crash-x.txt");
		}
	);

	itMongo(
		"crash_loop only when four crashes fall inside one window",
		async () => {
			const owner = await createUser("owner");
			const slow = await createGameServer(owner.id);
			const start = Date.UTC(2026, 9, 1);
			const minute = 60_000;
			for (let index = 0; index < 4; index += 1) {
				await recordCrashIncident({
					consoleLines: ["boom"],
					now: new Date(start + index * 9 * minute),
					server: slow,
				});
			}
			const chained = await CrashIncident.find({ serverId: slow._id }).lean();
			expect(chained).toHaveLength(1);
			expect(chained[0]?.occurrences).toBe(4);
			expect(chained[0]?.state).toBe("crashed");
			expect(chained[0]?.recentAts?.length).toBeLessThan(4);

			const fast = await createGameServer(owner.id);
			for (let index = 0; index < 4; index += 1) {
				await recordCrashIncident({
					consoleLines: ["boom"],
					now: new Date(start + index * minute),
					server: fast,
				});
			}
			const looped = await CrashIncident.find({ serverId: fast._id }).lean();
			expect(looped).toHaveLength(1);
			expect(looped[0]?.state).toBe("crash_loop");
		}
	);

	itMongo(
		"keeps at most MAX_CRASH_INCIDENTS_PER_SERVER per server",
		async () => {
			const owner = await createUser("owner");
			const server = await createGameServer(owner.id);
			const start = Date.UTC(2026, 9, 1);
			for (let index = 0; index <= MAX_CRASH_INCIDENTS_PER_SERVER; index += 1) {
				await recordCrashIncident({
					consoleLines: ["boom"],
					now: new Date(start + index * 3_600_000),
					server,
				});
			}
			expect(await CrashIncident.countDocuments()).toBe(
				MAX_CRASH_INCIDENTS_PER_SERVER
			);
			const oldest = await CrashIncident.findOne({}).sort({ at: 1 }).lean();
			expect(oldest?.at.getTime()).toBe(start + 3_600_000);
		}
	);

	itMongo("the crash notification names the cause", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, { name: "Crashy" });
		const serverId = server._id.toString();
		const notifier = new Notifier({
			email: null,
			secret: "s".repeat(32),
			webUrl: "https://app.test",
		});
		await NotificationChannel.create({
			createdBy: owner.id,
			events: ["server.crashed", "server.crash_loop"],
			kind: "webhook",
			ownerId: owner.id,
			serverId: server._id,
			target: notifier.seal("https://hooks.example.com/x"),
		});
		for (let index = 0; index < 4; index += 1) {
			await notifier.handleActivity({
				createdAt: new Date(),
				message: "Game crashed: exit 137",
				metadata: { incidentId: "inc-1", signatures: ["out-of-memory"] },
				serverId,
				type: "power.crashed",
			});
		}
		await notifier.settle();
		const payloads = (await NotificationOutbox.find({}).lean()).map(
			(entry) =>
				entry.payload as {
					data: Record<string, unknown>;
					event: string;
					message: string;
				}
		);
		const crashed = payloads.find(
			(payload) => payload.event === "server.crashed"
		);
		expect(crashed?.message).toBe(
			"Game crashed: exit 137 (likely cause: Out of memory)"
		);
		expect(crashed?.data).toMatchObject({
			incidentId: "inc-1",
			signatures: ["out-of-memory"],
		});
		const loop = payloads.find(
			(payload) => payload.event === "server.crash_loop"
		);
		expect(loop?.message).toContain("(likely cause: Out of memory)");
		expect(loop?.data).toMatchObject({ crashes: 4, incidentId: "inc-1" });
		await notifier.stop();
	});
});

describe("v7 P7: file search route", () => {
	itMongo("forwards params, gates on fs-search and files.read", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const result: FsSearchResult = {
			matches: [
				{ line: 3, path: "/config/a.yml", preview: "motd: hi", size: 10 },
			],
			scanned: 42,
			truncated: true,
		};
		const agent = new FakeAgent(t.deps.hub, serverId, {
			features: ["fs-search"],
			handlers: { "fs.search": () => result },
		});
		await agent.connect();
		const base = `/api/servers/${serverId}/files/search`;
		const ok = await t.request(
			owner,
			"GET",
			`${base}?root=/config&name=*.yml&content=motd&caseSensitive=true&limit=7`
		);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual(result);
		expect(agent.calls.at(-1)).toEqual({
			method: "fs.search",
			params: {
				caseSensitive: true,
				content: "motd",
				includeSkipped: false,
				maxFileBytes: 1024 * 1024,
				maxResults: 7,
				name: "*.yml",
				root: "/config",
			},
		});
		expect((await t.request(owner, "GET", base)).status).toBe(400);
		const blind = await member(server._id, "blind", ["console.read"]);
		const blindResponse = await t.request(blind, "GET", `${base}?name=x`);
		expect(blindResponse.status).toBe(403);
		expect(await blindResponse.json()).toMatchObject({
			error: { code: "forbidden" },
		});
		const reader = await member(server._id, "reader", ["files.read"]);
		expect((await t.request(reader, "GET", `${base}?name=x`)).status).toBe(200);
	});

	itMongo("an outdated agent gives 409 agent_outdated", async () => {
		const t = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const serverId = server._id.toString();
		const agent = new FakeAgent(t.deps.hub, serverId, { features: [] });
		await agent.connect();
		const response = await t.request(
			owner,
			"GET",
			`/api/servers/${serverId}/files/search?name=server.properties`
		);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: { code: "agent_outdated" },
		});
		expect(agent.calls.filter((call) => call.method === "fs.search")).toEqual(
			[]
		);
	});
});

describe("v7 L3b: WAKER_TOKEN_PREVIOUS", () => {
	const CURRENT = "c".repeat(40);
	const PREVIOUS = "p".repeat(40);
	const headersFor = (master: string) => ({
		authorization: `Bearer ${wakerNodeToken(master, "fsn1", "4242")}`,
		[WAKER_HEADERS.location]: "fsn1",
		[WAKER_HEADERS.serverId]: "4242",
		[WAKER_HEADERS.version]: "test",
		"x-forwarded-for": "198.51.100.7",
	});

	itMongo("current ok, previous ok + header + metric, third 401", async () => {
		resetCounters();
		const t = createTestApp({
			config: { wakerToken: CURRENT, wakerTokenPrevious: PREVIOUS },
		});
		const failures: string[] = [];
		const { authFailures } = t.deps.limits;
		const take = authFailures.take.bind(authFailures);
		authFailures.take = (key: string, cost?: number) => {
			failures.push(key);
			return take(key, cost);
		};
		const path = `${WAKER_API_PREFIX}/assignments`;
		const current = await t.request(
			null,
			"GET",
			path,
			undefined,
			headersFor(CURRENT)
		);
		expect(current.status).toBe(200);
		expect(current.headers.get(WAKER_TOKEN_STALE_HEADER)).toBeNull();
		const previous = await t.request(
			null,
			"GET",
			path,
			undefined,
			headersFor(PREVIOUS)
		);
		expect(previous.status).toBe(200);
		expect(previous.headers.get(WAKER_TOKEN_STALE_HEADER)).toBe("1");
		expect(wakerAuthPrevious.samples()).toEqual([
			{ labels: { location: "fsn1" }, value: 1 },
		]);
		expect(failures).toEqual([]);
		const third = await t.request(
			null,
			"GET",
			path,
			undefined,
			headersFor("t".repeat(40))
		);
		expect(third.status).toBe(401);
		// Without a previous token configured the old one is refused.
		const after = createTestApp({ config: { wakerToken: CURRENT } });
		expect(
			(await after.request(null, "GET", path, undefined, headersFor(PREVIOUS)))
				.status
		).toBe(401);
		resetCounters();
	});
});

describe("v7 L3a: re-sealing after a rotation", () => {
	const OLD = "o".repeat(40);
	const NEW = "n".repeat(40);
	const ring = [
		{ value: NEW, version: 1 },
		{ value: OLD, version: 0 },
	];

	itMongo("the CLI counts per key version and re-seals once", async () => {
		const old = new SecretBox(OLD, NOTIFICATION_BOX_PURPOSE);
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		await NotificationChannel.create({
			createdBy: owner.id,
			events: ["server.crashed"],
			kind: "webhook",
			ownerId: owner.id,
			secret: old.seal("signing"),
			serverId: server._id,
			target: old.seal("https://hooks.example.com/a"),
		});
		await NotificationChannel.create({
			createdBy: owner.id,
			events: ["server.crashed"],
			kind: "discord",
			ownerId: owner.id,
			serverId: server._id,
			target: new SecretBox("z".repeat(40), NOTIFICATION_BOX_PURPOSE).seal("x"),
		});
		const dry = await resealNotificationChannels(ring, { dryRun: true });
		expect(dry).toEqual({
			byKey: { unreadable: 1, v0: 2 },
			channels: 2,
			resealed: 2,
		});
		const real = await resealNotificationChannels(ring, { dryRun: false });
		expect(real.resealed).toBe(2);
		const again = await resealNotificationChannels(ring, { dryRun: false });
		expect(again).toEqual({
			byKey: { unreadable: 1, v1: 2 },
			channels: 2,
			resealed: 0,
		});
		const channel = await NotificationChannel.findOne({
			kind: "webhook",
		}).lean();
		const box = new SecretBox(ring, NOTIFICATION_BOX_PURPOSE);
		expect(box.open(channel?.target ?? "")).toBe("https://hooks.example.com/a");
		expect(box.open(channel?.secret ?? "")).toBe("signing");
	});

	itMongo("the notifier re-seals lazily after a delivery", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const old = new SecretBox(OLD, NOTIFICATION_BOX_PURPOSE);
		const channel = await NotificationChannel.create({
			createdBy: owner.id,
			events: ["server.crashed"],
			kind: "webhook",
			ownerId: owner.id,
			secret: old.seal("signing-secret"),
			serverId: server._id,
			target: old.seal("https://hooks.example.com/b"),
		});
		const delivered: string[] = [];
		const notifier = new Notifier({
			allowPrivateHosts: true,
			email: null,
			fetch: ((url: string) => {
				delivered.push(url);
				return Promise.resolve(new Response(null, { status: 204 }));
			}) as unknown as typeof fetch,
			resolveHost: () => Promise.resolve(["203.0.113.9"]),
			secret: ring,
			webUrl: "https://app.test",
		});
		await notifier.emit(server._id.toString(), {
			data: {},
			event: "server.crashed",
			message: "crashed",
		});
		await notifier.settle();
		await notifier.deliverDue();
		expect(delivered).toEqual(["https://hooks.example.com/b"]);
		const fresh = await NotificationChannel.findById(channel._id).lean();
		expect(fresh?.target.startsWith("v2.1.")).toBe(true);
		expect(notifier.open(fresh?.target ?? null)).toBe(
			"https://hooks.example.com/b"
		);
		expect(fresh?.secret?.startsWith("v2.1.")).toBe(true);
		expect(notifier.open(fresh?.secret ?? null)).toBe("signing-secret");
		await notifier.stop();
	});
});

describe("v7 L5 + L14: provisioner", () => {
	function worker(
		run: () => Promise<unknown>,
		bus: ServerBus,
		alerts: HostKeyMismatchInfo[] = []
	) {
		const queue = new JobQueue();
		return {
			queue,
			worker: new ProvisionerWorker({
				bus,
				driver: { name: "local", run: run as never },
				hub: {
					call: () => Promise.resolve({}),
					disconnect: () => undefined,
					isConnected: () => false,
					waitForConnection: () => Promise.resolve(false),
				} as never,
				onHostKeyMismatch: (info) => {
					alerts.push(info);
					return Promise.resolve();
				},
				queue,
				store: new ServerStore(bus, { dnsZone: null }),
			}),
		};
	}

	itMongo("a host key mismatch fails the job at once and alerts", async () => {
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id, { status: "active" });
		const serverId = server._id.toString();
		const alerts: HostKeyMismatchInfo[] = [];
		const { queue, worker: w } = worker(
			() =>
				Promise.reject(
					new Error(`${HOST_KEY_MISMATCH_CODE}: Host key verification failed.`)
				),
			new ServerBus(),
			alerts
		);
		await queue.enqueue(serverId, "redeploy");
		const job = await queue.claimNext(w.workerId);
		await w.runJob(job as never, new AbortController().signal);
		const done = await ProvisionJob.findOne({}).lean();
		expect(done?.status).toBe("failed");
		expect(done?.attempts).toBe(1);
		expect(done?.errorClass).toBe("internal");
		expect(done?.error).toContain(HOST_KEY_MISMATCH_CODE);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({ action: "redeploy", serverId });
	});

	itMongo(
		"a hibernate job evicts the bus caches; fleet shows the host key",
		async () => {
			const owner = await createUser("owner");
			const fingerprint = `SHA256:${"a".repeat(43)}`;
			const server = await createGameServer(owner.id, {
				hetzner: { hostKeyFingerprint: fingerprint },
				status: "active",
			});
			const serverId = server._id.toString();
			const bus = new ServerBus();
			bus.appendConsole(serverId, ["line"]);
			bus.setStats(serverId, { cpu: 1 } as never);
			const { queue, worker: w } = worker(
				() => Promise.resolve({ hetzner: { serverId: null } }),
				bus
			);
			await queue.enqueue(serverId, "hibernate");
			const job = await queue.claimNext(w.workerId);
			await w.runJob(job as never, new AbortController().signal);
			expect((await ProvisionJob.findOne({}).lean())?.status).toBe("succeeded");
			expect(bus.consoleSize(serverId)).toBe(0);
			expect(bus.getStats(serverId)).toBeNull();

			const t = createTestApp();
			const overview = await t.deps.fleet.overview();
			expect(
				overview.agents.find((agent) => agent.serverId === serverId)
					?.hostKeyFingerprint
			).toBe(fingerprint);
		}
	);

	itMongo("the maintenance tick runs the bus idle sweep", async () => {
		const bus = new ServerBus();
		let swept = 0;
		bus.sweepIdle = () => {
			swept += 1;
			return [];
		};
		const t = createTestApp();
		const loop = new MaintenanceLoop({ ...t.deps, bus });
		await loop.tick();
		expect(swept).toBe(1);
		await waitFor(() => loop.lastTickAt);
	});
});
