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
import { BackupRecord } from "@alchemy/db/models/backup-record.model";
import { FleetRollout } from "@alchemy/db/models/fleet-rollout.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { PlatformLock } from "@alchemy/db/models/platform-lock.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import {
	ProvisionerSlot,
	ProvisionerState,
} from "@alchemy/db/models/provisioner-slot.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { ServerMetric } from "@alchemy/db/models/server-metric.model";
import { SftpCredential } from "@alchemy/db/models/sftp-credential.model";
import { TrialAccount } from "@alchemy/db/models/trial-account.model";
import { WsTicket } from "@alchemy/db/models/ws-ticket.model";
import type { AccountDto, GameServerDto } from "@alchemy/shared/api";
import type { ApiKeyDto, CreateApiKeyResponse } from "@alchemy/shared/api-keys";
import { API_ROUTES, toHonoPath } from "@alchemy/shared/openapi";
import { TRIAL } from "@alchemy/shared/plans";
import { LEGAL_VERSION } from "@alchemy/shared/legal";
import mongoose from "mongoose";

import {
	acquireProvisionerSlot,
	releaseProvisionerSlot,
} from "../src/provisioner/capacity";
import { JobQueue } from "../src/provisioner/queue";
import { redeemWsTicket } from "../src/services/ws-tickets";
import {
	createGameServer,
	createTestApp,
	createUser,
	type TestUser,
} from "./helpers/app";
import { FakeAgent } from "./helpers/fake-agent";
import { startTestMongo, type TestMongo } from "./helpers/mongo";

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
			ActivityLog.deleteMany({}),
			ProvisionJob.deleteMany({}),
			PlatformLock.deleteMany({}),
			BackupRecord.deleteMany({}),
			FleetRollout.deleteMany({}),
			ProvisionerSlot.deleteMany({}),
			ProvisionerState.deleteMany({}),
			SftpCredential.deleteMany({}),
			TrialAccount.deleteMany({}),
			WsTicket.deleteMany({}),
			ServerMetric.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
			mongoose.connection.collection("apikey").deleteMany({}),
		]);
	}
});

const itMongo = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
	test(
		name,
		async () => {
			if (!mongo) {
				return;
			}
			await fn();
		},
		timeout
	);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;

describe("v4 contract", () => {
	test("every registry route is mounted and every /api route is listed", () => {
		const { app } = createTestApp();
		const mounted = new Set(
			app.routes
				.filter((r) => r.method !== "ALL")
				.map((r) => `${r.method} ${r.path}`)
		);
		const listed = new Set(
			API_ROUTES.map((r) => `${r.method} ${toHonoPath(r.path)}`)
		);
		expect([...listed].filter((r) => !mounted.has(r))).toEqual([]);
		// The document does not describe itself.
		const unlisted = [...mounted].filter(
			(r) =>
				r.includes("/api/") &&
				!r.includes("/api/auth") &&
				!listed.has(r) &&
				r !== "GET /api/openapi.json"
		);
		expect(unlisted).toEqual([]);
	});

	itMongo("serves the OpenAPI document and catalog features", async () => {
		const { request } = createTestApp({ config: { dnsZone: "play.test" } });
		const doc = await json<{ openapi: string; paths: Record<string, unknown> }>(
			await request(null, "GET", "/api/openapi.json")
		);
		expect(doc.openapi).toBe("3.1.0");
		expect(Object.keys(doc.paths)).toContain("/api/servers/{id}/backups");
		const catalog = await json<{ features: Record<string, unknown> }>(
			await request(null, "GET", "/api/catalog")
		);
		expect(catalog.features).toEqual({
			curseforge: false,
			dnsZone: "play.test",
			// v5 (optional) features.
			legalVersion: LEGAL_VERSION,
			offsiteBackups: false,
			publicStatus: true,
			sftp: true,
			staticIpAddon: true,
			statusPageUrl: null,
			supportDiscordUrl: null,
			supportEmail: null,
			trial: true,
			turnstileSiteKey: null,
			vanityDomains: true,
			waitlist: true,
		});
	});
});

describe("v4 API keys", () => {
	const scope = (overrides: Record<string, unknown> = {}) => ({
		permissions: ["console.read", "power"],
		serverIds: "*",
		...overrides,
	});

	async function createKey(
		request: ReturnType<typeof createTestApp>["request"],
		user: TestUser,
		body: Record<string, unknown>
	): Promise<CreateApiKeyResponse> {
		const response = await request(user, "POST", "/api/account/api-keys", {
			name: "ci",
			...body,
		});
		expect(response.status).toBe(201);
		return json<CreateApiKeyResponse>(response);
	}

	itMongo("keys authenticate, are scoped and attributed", async () => {
		const { request } = createTestApp();
		const owner = await createUser("owner");
		const server = await createGameServer(owner.id);
		const other = await createGameServer(owner.id, { slug: "mc-other1" });
		const created = await createKey(request, owner, {
			scope: scope({ serverIds: [server._id.toString()] }),
		});
		expect(created.key.startsWith("agc_")).toBe(true);
		expect(created.apiKey.start?.startsWith("agc_")).toBe(true);
		const auth = { authorization: `Bearer ${created.key}` };
		const list = await json<{ servers: GameServerDto[] }>(
			await request(null, "GET", "/api/servers", undefined, auth)
		);
		expect(list.servers.map((s) => s.id)).toEqual([server._id.toString()]);
		expect(list.servers[0]?.access).toEqual({
			permissions: ["console.read", "power"],
			role: "member",
		});
		// Out of scope = 404; outside the key's permissions = 403.
		expect(
			(await request(null, "GET", `/api/servers/${other._id}`, undefined, auth))
				.status
		).toBe(404);
		expect(
			(
				await request(
					null,
					"PATCH",
					`/api/servers/${server._id}`,
					{ name: "Renamed" },
					auth
				)
			).status
		).toBe(403);
		// Keys cannot manage keys.
		const forbidden = await request(
			null,
			"GET",
			"/api/account/api-keys",
			undefined,
			{
				"x-api-key": created.key,
			}
		);
		expect(forbidden.status).toBe(403);
		expect(
			(await json<{ error: { code: string } }>(forbidden)).error.code
		).toBe("session_required");
		// Activity of key requests carries the key.
		const hibernate = await request(
			null,
			"POST",
			`/api/servers/${server._id}/hibernate`,
			undefined,
			auth
		);
		expect(hibernate.status).toBe(200);
		const activity = await json<{
			activity: { actorType?: string; keyId?: string | null; type: string }[];
		}>(await request(owner, "GET", `/api/servers/${server._id}/activity`));
		const entry = activity.activity.find((a) => a.type === "server.hibernate");
		expect(entry?.actorType).toBe("api_key");
		expect(entry?.keyId).toBe(created.apiKey.id);
	});

	itMongo("member keys never exceed the member's live access", async () => {
		const { request } = createTestApp();
		const owner = await createUser("owner2");
		const member = await createUser("member2");
		const server = await createGameServer(owner.id);
		await ServerMember.create({
			invitedBy: owner.id,
			permissions: ["console.read"],
			serverId: server._id,
			userId: member.id,
		});
		const created = await createKey(request, member, {
			scope: scope({
				ownerKey: true,
				permissions: ["console.read", "power", "delete"],
			}),
		});
		const auth = { authorization: `Bearer ${created.key}` };
		const dto = await json<GameServerDto>(
			await request(null, "GET", `/api/servers/${server._id}`, undefined, auth)
		);
		expect(dto.access).toEqual({
			permissions: ["console.read"],
			role: "member",
		});
		expect(
			(
				await request(
					null,
					"POST",
					`/api/servers/${server._id}/hibernate`,
					undefined,
					auth
				)
			).status
		).toBe(403);
		await ServerMember.deleteMany({});
		expect(
			(
				await request(
					null,
					"GET",
					`/api/servers/${server._id}`,
					undefined,
					auth
				)
			).status
		).toBe(404);
	});

	itMongo("update, list, revoke and invalid keys", async () => {
		const { request } = createTestApp();
		const owner = await createUser("owner3");
		const created = await createKey(request, owner, {
			expiresInDays: 30,
			scope: scope(),
		});
		const keys = await json<{ keys: ApiKeyDto[] }>(
			await request(owner, "GET", "/api/account/api-keys")
		);
		expect(keys.keys).toHaveLength(1);
		expect(keys.keys[0]?.expiresAt).not.toBeNull();
		const updated = await json<ApiKeyDto>(
			await request(
				owner,
				"PATCH",
				`/api/account/api-keys/${created.apiKey.id}`,
				{
					enabled: false,
					name: "renamed",
				}
			)
		);
		expect(updated).toMatchObject({ enabled: false, name: "renamed" });
		const auth = { authorization: `Bearer ${created.key}` };
		expect(
			(await request(null, "GET", "/api/servers", undefined, auth)).status
		).toBe(401);
		expect(
			(
				await request(
					owner,
					"DELETE",
					`/api/account/api-keys/${created.apiKey.id}`
				)
			).status
		).toBe(200);
		expect(
			(
				await request(
					owner,
					"DELETE",
					`/api/account/api-keys/${created.apiKey.id}`
				)
			).status
		).toBe(404);
		expect(
			(
				await request(null, "GET", "/api/servers", undefined, {
					authorization: "Bearer agc_nope",
				})
			).status
		).toBe(401);
		// The plugin's own HTTP endpoints are closed.
		expect(
			(await request(owner, "POST", "/api/auth/api-key/create", {})).status
		).toBe(404);
	});

	itMongo(
		"WebSocket tickets are single use and bound to the server",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("owner4");
			const server = await createGameServer(owner.id);
			const response = await request(owner, "POST", "/api/ws-ticket", {
				serverId: server._id.toString(),
			});
			expect(response.status).toBe(201);
			const { ticket, url } = await json<{ ticket: string; url: string }>(
				response
			);
			expect(url).toContain(`ticket=${encodeURIComponent(ticket)}`);
			expect(
				await redeemWsTicket(ticket, "65a000000000000000000099")
			).toBeNull();
			expect(await redeemWsTicket(ticket, server._id.toString())).toMatchObject(
				{ keyId: null, userId: owner.id }
			);
			expect(await redeemWsTicket(ticket, server._id.toString())).toBeNull();
			const stranger = await createUser("stranger4");
			expect(
				(
					await request(stranger, "POST", "/api/ws-ticket", {
						serverId: server._id.toString(),
					})
				).status
			).toBe(404);
		}
	);

	itMongo("account reports operators and the trial", async () => {
		const { request } = createTestApp({
			config: { adminEmails: new Set(["boss@example.test"]) },
		});
		const boss = await createUser("boss");
		const account = await json<AccountDto>(
			await request(boss, "GET", "/api/account")
		);
		expect(account.isAdmin).toBe(true);
		expect(account.trial).toMatchObject({
			eligible: true,
			freeHoursRemaining: TRIAL.freeHours,
			freeHoursTotal: TRIAL.freeHours,
		});
		const unverified = await createUser("unverified", {
			email: "boss2@example.test",
			emailVerified: false,
		});
		const other = await json<AccountDto>(
			await request(unverified, "GET", "/api/account")
		);
		expect(other.isAdmin).toBe(false);
		expect(other.trial.reason).toBe("email_unverified");
	});
});

describe("v4 server settings", () => {
	itMongo(
		"extra ports, subdomain, SFTP and public status queue a network redeploy",
		async () => {
			const { deps, request } = createTestApp({
				config: { dnsZone: "play.test" },
			});
			const owner = await createUser("ports");
			const server = await createGameServer(owner.id, {
				agent: {
					buildId: null,
					connectedAt: new Date(),
					egress: null,
					egressCheckedAt: null,
					features: ["sftp"],
					hostname: "vm",
					protocolVersion: 1,
					version: "t",
				},
			});
			const id = server._id.toString();
			const patched = await request(owner, "PATCH", `/api/servers/${id}`, {
				extraPorts: [
					{ preset: "geyser" },
					{ label: "Dynmap", port: 8123, protocol: "tcp" },
				],
				publicStatus: { enabled: true, publicWake: true },
				sftpEnabled: true,
				subdomain: "Castle",
			});
			expect(patched.status).toBe(200);
			const dto = await json<GameServerDto>(patched);
			expect(dto).toMatchObject({
				connectAddress: "castle.play.test:25565",
				platformHostname: "castle.play.test",
				publicStatus: {
					enabled: true,
					publicWake: true,
					showPlayerNames: false,
				},
				sftpEnabled: true,
				subdomain: "castle",
			});
			expect(dto.extraPorts?.map((p) => p.port)).toEqual([19_132, 8123]);
			const jobs = await ProvisionJob.find({ serverId: server._id }).lean();
			expect(jobs).toHaveLength(1);
			expect(jobs[0]).toMatchObject({
				action: "redeploy",
				priority: 1,
				scope: "network",
				status: "queued",
			});
			const summaries = await json<{ jobs: { scope?: string }[] }>(
				await request(owner, "GET", `/api/servers/${id}/jobs`)
			);
			expect(summaries.jobs[0]?.scope).toBe("network");
			// Another change merges into the queued job.
			await request(owner, "PATCH", `/api/servers/${id}`, { extraPorts: [] });
			expect(await ProvisionJob.countDocuments({ serverId: server._id })).toBe(
				1
			);
			// The label is unique; releasing it disables the public page.
			const second = await createGameServer(owner.id, { slug: "mc-second" });
			const taken = await request(
				owner,
				"PATCH",
				`/api/servers/${second._id}`,
				{ subdomain: "castle" }
			);
			expect(taken.status).toBe(409);
			expect((await json<{ error: { code: string } }>(taken)).error.code).toBe(
				"subdomain_taken"
			);
			const released = await json<GameServerDto>(
				await request(owner, "PATCH", `/api/servers/${id}`, { subdomain: null })
			);
			expect(released.subdomain).toBeNull();
			expect(released.publicStatus?.enabled).toBe(false);
			const available = await json<{ available: boolean }>(
				await request(owner, "GET", "/api/subdomains/castle/available")
			);
			expect(available.available).toBe(true);
			const reserved = await json<{ reason: string }>(
				await request(owner, "GET", "/api/subdomains/admin/available")
			);
			expect(reserved.reason).toBe("reserved");
			expect(deps.config.dnsZone).toBe("play.test");
		}
	);

	itMongo("invalid ports and plan limits are refused", async () => {
		const { request } = createTestApp();
		const owner = await createUser("ports2");
		const server = await createGameServer(owner.id);
		const reserved = await request(
			owner,
			"PATCH",
			`/api/servers/${server._id}`,
			{
				extraPorts: [{ label: "ssh", port: 2022, protocol: "tcp" }],
			}
		);
		expect(reserved.status).toBe(400);
		expect(await json(reserved)).toMatchObject({
			error: {
				code: "ports_invalid",
				details: { code: "reserved", port: 2022 },
			},
		});
		const clash = await request(owner, "PATCH", `/api/servers/${server._id}`, {
			extraPorts: [{ label: "x", port: 25_565, protocol: "tcp" }],
		});
		expect(clash.status).toBe(400);
		const trial = await createGameServer(owner.id, {
			planId: "spark",
			slug: "mc-trial1",
			trial: {
				active: true,
				deletionWarnedAt: null,
				freeMinutesRemaining: 600,
				lastActiveAt: new Date(),
				meteredThrough: null,
				upgradePlanId: null,
			},
		});
		expect(
			(
				await request(owner, "PATCH", `/api/servers/${trial._id}`, {
					extraPorts: [{ preset: "geyser" }],
				})
			).status
		).toBe(400);
		const sftp = await request(owner, "PATCH", `/api/servers/${trial._id}`, {
			sftpEnabled: true,
		});
		expect(sftp.status).toBe(409);
		expect((await json<{ error: { code: string } }>(sftp)).error.code).toBe(
			"sftp_unavailable"
		);
		// Without a DNS zone there are no subdomains.
		expect(
			(
				await request(owner, "PATCH", `/api/servers/${server._id}`, {
					subdomain: "castle",
				})
			).status
		).toBe(409);
	});

	itMongo("agent hello and health persist the fleet view", async () => {
		const { deps } = createTestApp({ config: { agentBuildId: "build-new" } });
		const owner = await createUser("hello");
		const server = await createGameServer(owner.id);
		const agent = new FakeAgent(deps.hub, server._id.toString(), {
			buildId: "build-old",
			features: ["agent-health", "agent-requests"],
		});
		await agent.connect();
		expect(agent.sentOf("welcome")[0]).toMatchObject({
			controlFeatures: ["agent-requests"],
		});
		await agent.event({ egress: "missing", event: "health", sftp: null });
		await agent.event({
			event: "console",
			lines: ["[12:00:00 INFO]: Starting minecraft server version 26.3"],
		});
		const fresh = await GameServer.findById(server._id).lean();
		expect(fresh?.agent).toMatchObject({
			buildId: "build-old",
			egress: "missing",
			features: ["agent-health", "agent-requests"],
		});
		expect(fresh?.lastRunVersion).toBe("26.3");
		expect(deps.store.toDto(fresh as never).agentOutdated).toBe(true);
		const fleet = await deps.fleet.overview();
		expect(fleet.summary).toMatchObject({
			connected: 1,
			egressMissing: 1,
			outdated: 1,
			total: 1,
		});
	});
});

describe("v4 provisioner capacity", () => {
	itMongo("global slots are leased across workers", async () => {
		const a = await acquireProvisionerSlot("worker-a", 2);
		const b = await acquireProvisionerSlot("worker-b", 2);
		expect([a, b].sort()).toEqual([0, 1]);
		expect(await acquireProvisionerSlot("worker-c", 2)).toBeNull();
		await releaseProvisionerSlot(a as number, "worker-a");
		expect(await acquireProvisionerSlot("worker-c", 2)).toBe(a);
	});

	itMongo("claims respect priority and per-server order", async () => {
		const queue = new JobQueue();
		const owner = await createUser("prio");
		const fleetServer = await createGameServer(owner.id, { slug: "mc-fleet1" });
		const userServer = await createGameServer(owner.id, { slug: "mc-user1" });
		await queue.enqueue(fleetServer._id.toString(), "redeploy", {
			priority: 2,
		});
		await queue.enqueue(userServer._id.toString(), "wake");
		const first = await queue.claimNext("w1");
		expect(first?.serverId.toString()).toBe(userServer._id.toString());
		const second = await queue.claimNext("w1");
		expect(second?.serverId.toString()).toBe(fleetServer._id.toString());
	});
});
