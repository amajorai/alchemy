import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { createHash } from "node:crypto";

import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { BackupRecord } from "@alchemy/db/models/backup-record.model";
import { FleetRollout } from "@alchemy/db/models/fleet-rollout.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { InstalledModRecord } from "@alchemy/db/models/installed-mod.model";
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
import type {
	BackupRecordDto,
	BackupsResponse,
} from "@alchemy/shared/backups-offsite";
import type { FleetResponse, FleetRolloutDto } from "@alchemy/shared/fleet";
import type { MetricsResponse } from "@alchemy/shared/metrics";
import { TRIAL } from "@alchemy/shared/plans";
import type { Backup, Stats } from "@alchemy/shared/protocol";
import type { PublicServerStatusDto } from "@alchemy/shared/public-status";
import type {
	SftpCredentialCreatedDto,
	SftpServerInfoDto,
} from "@alchemy/shared/sftp";
import mongoose from "mongoose";

import type {
	DriverContext,
	DriverResult,
	ProvisionDriver,
} from "../src/provisioner/drivers/types";
import { ProvisionerWorker } from "../src/provisioner/worker";
import { createGameServer, createTestApp, createUser } from "./helpers/app";
import { AgentRpcFailure, FakeAgent } from "./helpers/fake-agent";
import { startTestMongo, type TestMongo } from "./helpers/mongo";
import { S3Stub } from "./helpers/s3-stub";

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
			ServerMetric.deleteMany({}),
			InstalledModRecord.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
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

async function until<T>(
	read: () => Promise<T>,
	ok: (value: T) => boolean,
	timeoutMs = 5000
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (ok(value) || Date.now() > deadline) {
			return value;
		}
		await Bun.sleep(20);
	}
}

const sha = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

describe("v4 offsite backups", () => {
	const s3 = new S3Stub();
	afterAll(() => s3.stop());

	/** A scripted agent holding backups in memory (archives are byte arrays). */
	function backupAgent(
		hub: ReturnType<typeof createTestApp>["deps"]["hub"],
		serverId: string
	) {
		const archives = new Map<string, { backup: Backup; bytes: Uint8Array }>();
		const agent = new FakeAgent(hub, serverId, {
			features: ["offsite-backups", "disk-events"],
			handlers: {
				"backup.create": (raw) => {
					const { name } = raw as { name: string };
					const bytes = new TextEncoder().encode(`archive of ${name}`);
					const backup: Backup = {
						createdAt: Date.now(),
						id: `b${archives.size + 1}`,
						name,
						sha256: sha(bytes),
						sizeBytes: bytes.byteLength,
						status: "ready",
					};
					archives.set(backup.id, { backup, bytes });
					return backup;
				},
				"backup.delete": (raw) => {
					archives.delete((raw as { id: string }).id);
					return { ok: true };
				},
				"backup.fetch": async (raw) => {
					const params = raw as {
						id: string;
						name: string;
						sha256?: string;
						sizeBytes: number;
						url: string;
					};
					const response = await fetch(params.url);
					const bytes = new Uint8Array(await response.arrayBuffer());
					if (
						bytes.byteLength !== params.sizeBytes ||
						(params.sha256 && sha(bytes) !== params.sha256)
					) {
						throw new AgentRpcFailure("invalid_params", "checksum mismatch");
					}
					const backup: Backup = {
						createdAt: Date.now(),
						id: params.id,
						name: params.name,
						sha256: sha(bytes),
						sizeBytes: bytes.byteLength,
						status: "ready",
					};
					archives.set(params.id, { backup, bytes });
					return backup;
				},
				"backup.list": () => ({
					backups: [...archives.values()].map((a) => a.backup),
				}),
				"backup.restore": () => ({ ok: true }),
				"backup.upload": async (raw) => {
					const params = raw as {
						id: string;
						partSizeBytes: number;
						parts: { partNumber: number; url: string }[];
					};
					const archive = archives.get(params.id);
					if (!archive) {
						throw new AgentRpcFailure("not_found");
					}
					const parts: { etag: string; partNumber: number }[] = [];
					for (const part of params.parts) {
						const start = (part.partNumber - 1) * params.partSizeBytes;
						const body = archive.bytes.slice(
							start,
							start + params.partSizeBytes
						);
						const response = await fetch(part.url, { body, method: "PUT" });
						parts.push({
							etag: response.headers.get("etag") ?? "",
							partNumber: part.partNumber,
						});
					}
					return { parts, sizeBytes: archive.bytes.byteLength };
				},
			},
		});
		return { agent, archives };
	}

	itMongo(
		"copies offsite, lists while asleep, downloads, restores remote-only and sweeps",
		async () => {
			const config = s3.start();
			const { deps, request } = createTestApp({ config: { backupS3: config } });
			const owner = await createUser("backups");
			const server = await createGameServer(owner.id);
			const id = server._id.toString();
			const { agent } = backupAgent(deps.hub, id);
			await agent.connect();

			const created = await request(
				owner,
				"POST",
				`/api/servers/${id}/backups`,
				{ name: "Nightly", offsite: true }
			);
			expect(created.status).toBe(201);
			const record = await json<BackupRecordDto>(created);
			expect(record).toMatchObject({
				id: "b1",
				location: "local",
				name: "Nightly",
			});
			const both = await until(
				() => BackupRecord.findOne({ backupId: "b1" }).lean(),
				(doc) => doc?.location === "both"
			);
			expect(both?.uploadedAt).not.toBeNull();
			expect(both?.expiresAt).not.toBeNull();
			const key = `game-backups/${id}/b1.tar.gz`;
			expect(new TextDecoder().decode(s3.objects.get(key))).toBe(
				"archive of Nightly"
			);

			const listing = await json<BackupsResponse>(
				await request(owner, "GET", `/api/servers/${id}/backups`)
			);
			expect(listing.agentOnline).toBe(true);
			expect(listing.offsite).toMatchObject({
				enabled: true,
				reason: null,
				slots: 5,
				slotsUsed: 1,
			});
			expect(listing.backups[0]).toMatchObject({
				createdBy: { id: owner.id },
				id: "b1",
				location: "both",
			});

			const download = await request(
				owner,
				"GET",
				`/api/servers/${id}/backups/b1/download`
			);
			expect(download.status).toBe(302);
			const location = new URL(download.headers.get("location") ?? "");
			expect(location.host).toBe(new URL(config.endpoint).host);
			expect(
				location.searchParams.get("response-content-disposition")
			).toContain("Nightly.tar.gz");

			// Drop the local copy: the record becomes remote-only; restore fetches it first.
			await request(
				owner,
				"DELETE",
				`/api/servers/${id}/backups/b1?scope=local`
			);
			expect(
				(await BackupRecord.findOne({ backupId: "b1" }).lean())?.location
			).toBe("remote");
			const restore = await request(
				owner,
				"POST",
				`/api/servers/${id}/backups/b1/restore`
			);
			expect(restore.status).toBe(200);
			expect(agent.calls.map((c) => c.method)).toContain("backup.fetch");
			expect(
				(await BackupRecord.findOne({ backupId: "b1" }).lean())?.location
			).toBe("both");

			// Asleep: the list still answers from the records; restores need the agent.
			deps.hub.disconnect(id, "test");
			await Bun.sleep(20);
			const asleep = await json<BackupsResponse>(
				await request(owner, "GET", `/api/servers/${id}/backups`)
			);
			expect(asleep.agentOnline).toBe(false);
			expect(asleep.backups).toHaveLength(1);
			const offline = await request(
				owner,
				"POST",
				`/api/servers/${id}/backups/b1/restore`
			);
			expect(offline.status).toBe(409);

			// Expired remote copies are swept.
			await BackupRecord.updateOne(
				{ backupId: "b1" },
				{ $set: { expiresAt: new Date(Date.now() - 1000) } }
			);
			const swept = await deps.offsite.sweep();
			expect(swept.expired).toBe(1);
			expect(s3.objects.has(key)).toBe(false);
			expect(
				(await BackupRecord.findOne({ backupId: "b1" }).lean())?.location
			).toBe("local");
		}
	);

	itMongo("slots, disabled offsite and outdated agents", async () => {
		const config = s3.start();
		const { deps, request } = createTestApp({ config: { backupS3: config } });
		const owner = await createUser("slots");
		const server = await createGameServer(owner.id, { planId: "spark" });
		const id = server._id.toString();
		const { agent } = backupAgent(deps.hub, id);
		await agent.connect();
		await request(owner, "POST", `/api/servers/${id}/backups`, {
			name: "One",
			offsite: false,
		});
		for (let index = 0; index < 3; index += 1) {
			await BackupRecord.create({
				backupId: `old${index}`,
				location: "remote",
				name: "old",
				s3Key: `k${index}`,
				serverId: server._id,
				uploadedAt: new Date(),
			});
		}
		const full = await request(
			owner,
			"POST",
			`/api/servers/${id}/backups/b1/offsite`
		);
		expect(full.status).toBe(409);
		expect((await json<{ error: { code: string } }>(full)).error.code).toBe(
			"backup_slots_full"
		);

		const { request: plain } = createTestApp();
		expect(
			(await plain(owner, "GET", `/api/servers/${id}/backups/b1/download`))
				.status
		).toBe(409);
	});
});

describe("v4 SFTP", () => {
	itMongo(
		"credentials, sftp.auth over the tunnel and permissions",
		async () => {
			const { deps, request } = createTestApp();
			const owner = await createUser("sftp");
			const member = await createUser("sftpmember");
			const server = await createGameServer(owner.id, {
				sftpEnabled: true,
				slug: "mc-sftp01",
			});
			await ServerMember.create({
				invitedBy: owner.id,
				permissions: ["files.read"],
				serverId: server._id,
				userId: member.id,
			});
			const agent = new FakeAgent(deps.hub, server._id.toString(), {
				features: ["sftp", "agent-requests"],
				handlers: { "sftp.revoke": () => ({ closed: 1 }) },
			});
			await agent.connect();
			const created = await json<SftpCredentialCreatedDto>(
				await request(owner, "POST", "/api/account/sftp")
			);
			expect(created.password.length).toBeGreaterThan(20);
			const memberCredential = await json<SftpCredentialCreatedDto>(
				await request(member, "POST", "/api/account/sftp")
			);
			const login = async (username: string, password: string, id = "r") => {
				await agent.send({
					id,
					method: "sftp.auth",
					params: { password, remoteIp: "9.9.9.9", username },
					type: "request",
				});
				return agent.frames
					.filter((f) => f.type === "response" && f.id === id)
					.at(-1);
			};
			expect(
				await login(
					`${created.credential.sftpId}.mc-sftp01`,
					created.password,
					"a"
				)
			).toMatchObject({
				ok: true,
				result: {
					ok: true,
					permissions: { read: true, write: true },
					userId: owner.id,
				},
			});
			expect(
				await login(
					`${memberCredential.credential.sftpId}.mc-sftp01`,
					memberCredential.password,
					"b"
				)
			).toMatchObject({
				result: { ok: true, permissions: { read: true, write: false } },
			});
			expect(
				await login(`${created.credential.sftpId}.mc-sftp01`, "wrong", "c")
			).toMatchObject({
				result: { ok: false, reason: "invalid_credentials" },
			});
			expect(
				await login(
					`${created.credential.sftpId}.mc-other1`,
					created.password,
					"d"
				)
			).toMatchObject({
				result: { ok: false, reason: "wrong_server" },
			});
			// Rotation closes sessions; removing the member revokes too.
			await request(owner, "POST", "/api/account/sftp");
			expect(
				agent.calls.filter((c) => c.method === "sftp.revoke").length
			).toBeGreaterThan(0);
			const info = await json<SftpServerInfoDto>(
				await request(member, "GET", `/api/servers/${server._id}/sftp`)
			);
			expect(info).toMatchObject({
				enabled: true,
				port: 2022,
				readOnly: true,
				username: `${memberCredential.credential.sftpId}.mc-sftp01`,
			});
			const activity = await ActivityLog.findOne({ type: "sftp.login" }).lean();
			expect(activity?.actorType).toBe("sftp");
			// Keys cannot touch SFTP credentials (session only) -- covered by route registry.
			await GameServer.updateOne(
				{ _id: server._id },
				{ $set: { sftpEnabled: false } }
			);
			expect(
				await login(
					`${created.credential.sftpId}.mc-sftp01`,
					created.password,
					"e"
				)
			).toMatchObject({
				result: { ok: false },
			});
		}
	);
});

describe("v4 trial", () => {
	itMongo(
		"create, meter, exhaust, wake gate, waker reason and upgrade",
		async () => {
			const { deps, request } = createTestApp();
			const owner = await createUser("trial");
			const create = await request(owner, "POST", "/api/servers", {
				acceptEula: true,
				gameId: "minecraft-java",
				location: "fsn1",
				name: "Free one",
				planId: "spark",
				trial: true,
			});
			expect(create.status).toBe(201);
			const { server } = await json<{ server: { id: string; trial: unknown } }>(
				create
			);
			expect(server.trial).toEqual({
				deletionScheduledAt: null,
				freeHoursRemaining: TRIAL.freeHours,
			});
			const second = await request(owner, "POST", "/api/servers", {
				acceptEula: true,
				gameId: "minecraft-java",
				location: "fsn1",
				name: "Free two",
				planId: "spark",
				trial: true,
			});
			expect(second.status).toBe(403);
			expect(await json(second)).toMatchObject({
				error: {
					code: "trial_unavailable",
					details: { reason: "already_has_trial" },
				},
			});
			const unverified = await createUser("trialx", { emailVerified: false });
			expect(
				(
					await request(unverified, "POST", "/api/servers", {
						acceptEula: true,
						gameId: "minecraft-java",
						location: "fsn1",
						name: "x1",
						planId: "spark",
						trial: true,
					})
				).status
			).toBe(403);

			// Running minutes are charged; at zero the server hibernates.
			await GameServer.updateOne(
				{ _id: server.id },
				{ $set: { status: "active" } }
			);
			await TrialAccount.updateOne(
				{ userId: owner.id },
				{ $set: { freeMinutesRemaining: 3 } }
			);
			const start = new Date("2026-10-24T10:00:00Z");
			await deps.trial.meter(start);
			await deps.trial.meter(new Date(start.getTime() + 2 * 60_000));
			expect(
				(await TrialAccount.findOne({ userId: owner.id }).lean())
					?.freeMinutesRemaining
			).toBe(1);
			expect(
				await ActivityLog.exists({ type: "trial.hours_low" })
			).not.toBeNull();
			await deps.trial.meter(new Date(start.getTime() + 5 * 60_000));
			const exhausted = await GameServer.findById(server.id).lean();
			expect(exhausted?.trial?.freeMinutesRemaining).toBe(0);
			expect(exhausted?.desiredState).toBe("hibernated");
			expect(
				await ProvisionJob.exists({ action: "hibernate", serverId: server.id })
			).not.toBeNull();

			await GameServer.updateOne(
				{ _id: server.id },
				{ $set: { ipv4: "5.6.7.8", status: "hibernated", wakerServerId: "77" } }
			);
			const wake = await request(
				owner,
				"POST",
				`/api/servers/${server.id}/wake`
			);
			expect(wake.status).toBe(402);
			expect((await json<{ error: { code: string } }>(wake)).error.code).toBe(
				"trial_exhausted"
			);
			const { toAssignment, handleWakeRequest } = await import(
				"../src/routes/waker"
			);
			const doc = await GameServer.findById(server.id).exec();
			expect(toAssignment(doc as never, deps.billing)).toMatchObject({
				disabledReason: "trial_exhausted",
				state: "disabled",
			});
			expect(
				await handleWakeRequest(deps, "fsn1", "77", {
					gameId: "minecraft-java",
					ip: "5.6.7.8",
					reason: "minecraft_login",
				})
			).toMatchObject({ reason: "trial_exhausted", status: "rejected" });

			// Upgrading ends the trial (billing disabled: immediately).
			await deps.queue.cancelQueued(server.id, "test");
			const upgrade = await request(
				owner,
				"POST",
				`/api/servers/${server.id}/plan`,
				{ planId: "ember" }
			);
			expect(upgrade.status).toBe(200);
			expect((await GameServer.findById(server.id).lean())?.trial).toBeNull();
			const account = await json<{ trial: { reason: string | null } }>(
				await request(owner, "GET", "/api/account")
			);
			expect(account.trial.reason).toBe("hours_exhausted");
		}
	);

	itMongo("inactive trial servers are warned, then deleted", async () => {
		const { deps } = createTestApp();
		const owner = await createUser("idle");
		const now = new Date("2026-10-24T10:00:00Z");
		const old = await createGameServer(owner.id, {
			planId: "spark",
			slug: "mc-idle01",
			status: "hibernated",
			trial: {
				active: true,
				deletionWarnedAt: null,
				freeMinutesRemaining: 60,
				// Inside the warning window: warned now, deleted once the window passed.
				lastActiveAt: new Date(
					now.getTime() -
						(TRIAL.inactiveDeleteDays - TRIAL.deletionWarningDays + 1) *
							86_400_000
				),
				meteredThrough: null,
				upgradePlanId: null,
			},
		});
		const result = await deps.trial.sweepInactive(now);
		expect(result).toEqual({ deleted: 0, warned: 1 });
		expect(
			await ActivityLog.exists({
				serverId: old._id,
				type: "server.deletion_scheduled",
			})
		).not.toBeNull();
		expect((await deps.trial.sweepInactive(now)).warned).toBe(0);
		const later = new Date(
			now.getTime() + TRIAL.deletionWarningDays * 86_400_000
		);
		expect((await deps.trial.sweepInactive(later)).deleted).toBe(1);
		expect((await GameServer.findById(old._id).lean())?.status).toBe(
			"deleting"
		);
	});
});

describe("v4 metrics", () => {
	itMongo("per-minute samples, buckets and the upgrade insight", async () => {
		const { deps, request } = createTestApp();
		const owner = await createUser("metrics");
		const server = await createGameServer(owner.id, { planId: "spark" });
		const id = server._id.toString();
		const now = Date.now();
		const stats = (memory: number, rx: number): Stats => ({
			cpuPercent: 50,
			diskTotalBytes: 1000,
			diskUsedBytes: 400,
			memoryBytes: memory,
			memoryLimitBytes: 1000,
			netRxBytes: rx,
			netTxBytes: 0,
			players: { max: 20, online: 2 },
			timestamp: now,
			uptimeSeconds: 1,
		});
		const minute = Math.floor(now / 60_000) * 60_000 - 5 * 60_000;
		deps.metrics.record(id, stats(950, 100), minute + 1000);
		deps.metrics.record(id, stats(970, 400), minute + 30_000);
		deps.metrics.record(id, stats(500, 450), minute + 61_000);
		expect(await deps.metrics.flush(minute + 3 * 60_000)).toBe(2);
		// 3 hours of memory pressure in the last day -> upgrade suggestion.
		const docs = Array.from({ length: 180 }, (_, index) => ({
			at: new Date(now - (index + 10) * 60_000),
			cpuAvg: 10,
			cpuMax: 10,
			diskTotalBytes: 1000,
			diskUsedBytes: 400,
			memoryAvgBytes: 990,
			memoryLimitBytes: 1000,
			memoryMaxBytes: 995,
			netRxBytes: 0,
			netTxBytes: 0,
			playersMax: 0,
			serverId: server._id,
		}));
		await ServerMetric.insertMany(docs);
		const response = await json<MetricsResponse>(
			await request(
				owner,
				"GET",
				`/api/servers/${id}/metrics?range=1h&series=memory,netRx`
			)
		);
		expect(Object.keys(response.series).sort()).toEqual(["memory", "netRx"]);
		expect(response.bucketSeconds).toBe(60);
		// The whole hour is covered; minutes without samples are gaps.
		expect(response.series.memory?.length).toBeGreaterThanOrEqual(60);
		expect(response.series.memory?.some((p) => p.avg === null)).toBe(true);
		const first = response.series.memory?.find(
			(p) => p.t === new Date(minute).toISOString()
		);
		expect(first).toEqual({
			avg: 960,
			max: 970,
			t: new Date(minute).toISOString(),
		});
		expect(
			response.series.netRx?.find((p) => p.t === new Date(minute).toISOString())
				?.avg
		).toBe(300);
		expect(response.insights.upgrade?.minutesAbove).toBeGreaterThanOrEqual(180);
		expect(response.insights.upgrade?.suggestedPlanId).toBeTruthy();
		expect(
			(await request(owner, "GET", `/api/servers/${id}/metrics?series=bogus`))
				.status
		).toBe(400);
		deps.metrics.record(id, stats(990, 0));
		expect(await deps.metrics.checkMemoryAlerts()).toBe(1);
		expect(
			await ActivityLog.exists({ type: "metrics.memory_high" })
		).not.toBeNull();
		deps.metrics.record(id, stats(990, 0));
		expect(await deps.metrics.checkMemoryAlerts()).toBe(0);
	});
});

describe("v4 public status", () => {
	itMongo("off by default, then status, badge and wake", async () => {
		const { deps, request } = createTestApp({
			config: { dnsZone: "play.test" },
		});
		const owner = await createUser("public");
		const server = await createGameServer(owner.id, {
			ipv4: "5.6.7.8",
			status: "hibernated",
			subdomain: "castle",
			wakerServerId: "1",
		});
		expect(
			(await request(null, "GET", "/api/public/servers/castle")).status
		).toBe(404);
		expect(
			(await request(null, "GET", "/api/public/servers/nobody")).status
		).toBe(404);
		await GameServer.updateOne(
			{ _id: server._id },
			{
				$set: {
					publicStatus: {
						enabled: true,
						publicWake: true,
						showPlayerNames: false,
					},
				},
			}
		);
		const status = await request(null, "GET", "/api/public/servers/castle");
		expect(status.status).toBe(200);
		expect(status.headers.get("cache-control")).toContain("max-age=15");
		const body = await json<PublicServerStatusDto>(status);
		expect(body).toMatchObject({
			connectAddress: "castle.play.test:25565",
			label: "castle",
			state: "sleeping",
			wake: { available: true, requiresTurnstile: false },
		});
		expect(JSON.stringify(body)).not.toContain(server._id.toString());
		const badge = await request(
			null,
			"GET",
			"/api/public/servers/castle/badge.svg"
		);
		expect(badge.headers.get("content-type")).toContain("image/svg+xml");
		expect(await badge.text()).toContain("sleeping");
		const wake = await json<{ status: string }>(
			await request(
				null,
				"POST",
				"/api/public/servers/castle/wake",
				{},
				{ origin: "https://app.test" }
			)
		);
		expect(wake.status).toBe("queued");
		expect(
			await ProvisionJob.exists({ action: "wake", serverId: server._id })
		).not.toBeNull();
		expect(deps.limits.wake).toBeDefined();
	});

	itMongo(
		"turning the page off drops the cached response at once",
		async () => {
			const { request } = createTestApp({ config: { dnsZone: "play.test" } });
			const owner = await createUser("private");
			const server = await createGameServer(owner.id, {
				ipv4: "5.6.7.9",
				publicStatus: {
					enabled: true,
					publicWake: false,
					showPlayerNames: false,
				},
				subdomain: "keep",
			});
			expect(
				(await request(null, "GET", "/api/public/servers/keep")).status
			).toBe(200);
			const off = await request(owner, "PATCH", `/api/servers/${server._id}`, {
				publicStatus: { enabled: false },
			});
			expect(off.status).toBe(200);
			expect(
				(await request(null, "GET", "/api/public/servers/keep")).status
			).toBe(404);
			expect(
				(await request(null, "GET", "/api/public/servers/keep/badge.svg"))
					.status
			).toBe(404);
		}
	);
});

describe("v4 fleet", () => {
	itMongo("operators see the fleet and run staged rollouts", async () => {
		const { deps, request } = createTestApp({
			config: {
				adminEmails: new Set(["ops@example.test"]),
				adminToken: "t".repeat(40),
				agentBuildId: "new",
			},
		});
		const ops = await createUser("ops");
		const customer = await createUser("customer");
		for (let index = 0; index < 5; index += 1) {
			await createGameServer(customer.id, {
				agent: {
					buildId: "old",
					connectedAt: new Date(),
					egress: "active",
					egressCheckedAt: null,
					features: [],
					hostname: "vm",
					protocolVersion: 1,
					version: "t",
				},
				agentConnected: true,
				slug: `mc-fleet${index}`,
			});
		}
		expect((await request(customer, "GET", "/api/admin/fleet")).status).toBe(
			404
		);
		const fleet = await json<FleetResponse>(
			await request(ops, "GET", "/api/admin/fleet?outdated=true")
		);
		expect(fleet.summary).toMatchObject({ outdated: 5, total: 5 });
		expect(fleet.agents[0]?.ownerEmail).toBe(customer.email);
		const dry = await json<FleetRolloutDto>(
			await request(
				ops,
				"POST",
				"/api/admin/fleet/redeploy",
				{ batchSize: 2, canaryPercent: 20, dryRun: true },
				{ origin: "https://app.test" }
			)
		);
		expect(dry.batches.map((b) => b.servers)).toEqual([1, 2, 2]);
		expect(await ProvisionJob.countDocuments()).toBe(0);
		const created = await request(ops, "POST", "/api/admin/fleet/redeploy", {
			batchIntervalSeconds: 0,
			batchSize: 2,
			canaryPercent: 20,
		});
		expect(created.status).toBe(201);
		const rollout = await json<FleetRolloutDto>(created);
		expect(rollout.batches[0]?.status).toBe("running");
		const jobs = await ProvisionJob.find().lean();
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({ action: "redeploy", priority: 2 });
		// The canary succeeds once the agent is back on the target build.
		await ProvisionJob.updateOne(
			{ _id: jobs[0]?._id },
			{ $set: { finishedAt: new Date(), status: "succeeded" } }
		);
		await GameServer.updateOne(
			{ _id: jobs[0]?.serverId },
			{ $set: { "agent.buildId": "new" } }
		);
		await deps.fleet.tick();
		await deps.fleet.tick();
		const after = await json<FleetRolloutDto>(
			await request(ops, "POST", `/api/admin/fleet/rollouts/${rollout.id}/halt`)
		);
		expect(after.batches[0]).toMatchObject({
			status: "succeeded",
			succeeded: 1,
		});
		expect(after.status).toBe("halted");
		// Halting cancels the next batch's queued jobs.
		expect(await ProvisionJob.countDocuments({ status: "queued" })).toBe(0);
		const viaToken = await request(
			null,
			"GET",
			"/internal/admin/v1/fleet",
			undefined,
			{ authorization: `Bearer ${"t".repeat(40)}` }
		);
		expect(viaToken.status).toBe(200);
		expect(
			(
				await request(null, "GET", "/internal/admin/v1/fleet", undefined, {
					authorization: "Bearer wrong",
				})
			).status
		).toBe(401);
	});
});

describe("v4 network jobs", () => {
	itMongo(
		"a network redeploy keeps the status and the token of a local agent",
		async () => {
			const { deps } = createTestApp();
			const owner = await createUser("network");
			const server = await createGameServer(owner.id, {
				agentTokenHash: "a".repeat(64),
				status: "hibernated",
			});
			const seen: DriverContext[] = [];
			const driver: ProvisionDriver = {
				name: "local",
				run: (ctx: DriverContext): Promise<DriverResult> => {
					seen.push(ctx);
					return Promise.resolve({});
				},
			};
			await deps.queue.enqueue(server._id.toString(), "redeploy", {
				scope: "network",
			});
			const worker = new ProvisionerWorker({
				bus: deps.bus,
				driver,
				hub: deps.hub,
				queue: deps.queue,
				store: deps.store,
			});
			await worker.tick();
			await worker.settle();
			await worker.stop();
			expect(seen[0]?.scope).toBe("network");
			const fresh = await GameServer.findById(server._id).lean();
			expect(fresh).toMatchObject({
				agentTokenHash: "a".repeat(64),
				agentTokenHashNext: null,
				status: "hibernated",
			});
			expect((await ProvisionJob.findOne().lean())?.status).toBe("succeeded");
			expect(
				await ProvisionerSlot.countDocuments({ lockedBy: { $ne: null } })
			).toBe(0);
		}
	);
});

/** Fake upstream APIs (version lists, modpack and plugin sources). */
function upstream(
	routes: Record<string, (url: URL) => Response | Promise<Response>>
): typeof fetch {
	return (async (input: Request | string | URL) => {
		const url = new URL(
			typeof input === "string" || input instanceof URL ? input : input.url
		);
		// Longest prefix first (object keys are sorted by the formatter).
		const ordered = Object.entries(routes).sort(
			([a], [b]) => b.length - a.length
		);
		for (const [prefix, handler] of ordered) {
			if (url.toString().startsWith(prefix)) {
				return await handler(url);
			}
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
}

describe("v4 versions, worlds and modpacks", () => {
	const versionsFetch = upstream({
		"https://fill.papermc.io/v3/projects/paper": () =>
			Response.json({
				versions: {
					"1.21": ["1.21.11", "1.21.10"],
					"26.3": ["26.3", "26.3-rc-3"],
				},
			}),
		"https://piston-meta.mojang.com": () =>
			Response.json({
				latest: { release: "26.3", snapshot: "26.4-snapshot-5" },
				versions: [
					{
						id: "26.4-snapshot-5",
						releaseTime: "2026-10-01T00:00:00Z",
						type: "snapshot",
					},
					{ id: "26.3", releaseTime: "2026-09-01T00:00:00Z", type: "release" },
					{
						id: "1.12.2",
						releaseTime: "2017-09-18T00:00:00Z",
						type: "release",
					},
				],
			}),
	});

	itMongo("version catalog, downgrade confirmation and apply", async () => {
		const { deps, request } = createTestApp({ fetch: versionsFetch });
		const paper = await json<{
			latest: string;
			versions: { version: string; channel: string }[];
		}>(
			await request(null, "GET", "/api/catalog/minecraft/versions?type=PAPER")
		);
		expect(paper.latest).toBe("26.3");
		expect(paper.versions.map((v) => v.version)).toEqual([
			"26.3",
			"26.3-rc-3",
			"1.21.11",
			"1.21.10",
		]);
		const vanilla = await json<{
			versions: { supported: boolean; version: string }[];
		}>(
			await request(null, "GET", "/api/catalog/minecraft/versions?type=VANILLA")
		);
		expect(vanilla.versions.map((v) => v.version)).toEqual(["26.3", "1.12.2"]);
		expect(vanilla.versions[1]?.supported).toBe(false);

		const owner = await createUser("versions");
		const server = await createGameServer(owner.id, { lastRunVersion: "26.3" });
		const id = server._id.toString();
		const agent = new FakeAgent(deps.hub, id, {
			handlers: {
				"backup.create": () => ({
					createdAt: Date.now(),
					id: "safe1",
					name: "x",
					sizeBytes: 1,
					status: "ready",
				}),
				"config.apply": () => ({ ok: true }),
			},
		});
		await agent.connect();
		const downgrade = await request(
			owner,
			"POST",
			`/api/servers/${id}/version`,
			{ type: "PAPER", version: "1.21.11" }
		);
		expect(downgrade.status).toBe(409);
		expect(
			(await json<{ error: { code: string } }>(downgrade)).error.code
		).toBe("downgrade_requires_confirmation");
		expect(
			(
				await request(owner, "POST", `/api/servers/${id}/version`, {
					type: "VANILLA",
					version: "1.12.2",
				})
			).status
		).toBe(400);
		const changed = await request(owner, "POST", `/api/servers/${id}/version`, {
			confirmDowngrade: true,
			type: "PAPER",
			version: "1.21.11",
		});
		expect(changed.status).toBe(200);
		expect(await json(changed)).toEqual({
			backupId: "safe1",
			incompatibleMods: [],
			restarting: true,
		});
		const fresh = await GameServer.findById(id).lean();
		const vars = (fresh?.variables ?? {}) as unknown as Record<string, string>;
		expect(vars.VERSION).toBe("1.21.11");
		const apply = agent.calls.find((c) => c.method === "config.apply")
			?.params as { config: { env: Record<string, string> }; restart: boolean };
		expect(apply.restart).toBe(true);
		expect(apply.config.env.VERSION).toBe("1.21.11");
		const version = await json(
			await request(owner, "GET", `/api/servers/${id}/version`)
		);
		expect(version).toEqual({
			configured: "1.21.11",
			lastRunVersion: "26.3",
			type: "PAPER",
		});
	});

	itMongo(
		"worlds: gated by the feature, activate stops, syncs LEVEL and restarts",
		async () => {
			const { deps, request } = createTestApp();
			const owner = await createUser("worlds");
			const server = await createGameServer(owner.id);
			const id = server._id.toString();
			const old = new FakeAgent(deps.hub, id, { features: [] });
			await old.connect();
			const outdated = await request(owner, "GET", `/api/servers/${id}/worlds`);
			expect(outdated.status).toBe(409);
			expect(
				(await json<{ error: { code: string } }>(outdated)).error.code
			).toBe("agent_outdated");
			let state = "running";
			const worlds = (active: string) => ({
				active,
				layout: "java-split",
				worlds: [
					{
						active: active === "world",
						dimensionPaths: ["world_nether"],
						layout: "java-split",
						modifiedAt: null,
						name: "world",
						path: "world",
						seed: null,
						sizeBytes: null,
					},
					{
						active: active === "lobby",
						dimensionPaths: [],
						layout: "java-split",
						modifiedAt: null,
						name: "lobby",
						path: "lobby",
						seed: null,
						sizeBytes: null,
					},
				],
			});
			const agent = new FakeAgent(deps.hub, id, {
				features: ["worlds"],
				handlers: {
					"config.apply": () => ({ ok: true }),
					"fs.compress": () => ({ ok: true }),
					"fs.mkdir": () => ({ ok: true }),
					"power.start": () => {
						state = "running";
						return { ok: true };
					},
					"power.stop": () => {
						state = "stopped";
						return { ok: true };
					},
					"status.get": () => ({ config: null, state, stats: null }),
					"world.activate": (raw) => {
						expect(state).toBe("stopped");
						return worlds((raw as { name: string }).name);
					},
					"world.list": () => worlds("world"),
				},
			});
			await agent.connect();
			const listed = await json<{ active: string }>(
				await request(owner, "GET", `/api/servers/${id}/worlds`)
			);
			expect(listed.active).toBe("world");
			const activated = await request(
				owner,
				"POST",
				`/api/servers/${id}/worlds/activate`,
				{ backup: false, name: "lobby" }
			);
			expect(activated.status).toBe(200);
			expect(state).toBe("running");
			const level = ((await GameServer.findById(id).lean())?.variables ??
				{}) as unknown as Record<string, string>;
			expect(level.LEVEL).toBe("lobby");
			const download = await json<{ path: string }>(
				await request(owner, "POST", `/api/servers/${id}/worlds/download`, {
					name: "world",
				})
			);
			expect(download.path.startsWith("exports/world-")).toBe(true);
			const compress = agent.calls.find((c) => c.method === "fs.compress")
				?.params as { paths: string[] };
			expect(compress.paths).toEqual(["world", "world_nether"]);
			const bedrockOwner = await createUser("tf2");
			const tf2 = await createGameServer(bedrockOwner.id, {
				gameId: "tf2",
				slug: "tf2-abcd12",
			});
			expect(
				(await request(bedrockOwner, "GET", `/api/servers/${tf2._id}/worlds`))
					.status
			).toBe(409);
		}
	);

	itMongo(
		"modpacks: search, CurseForge off, preflight and install",
		async () => {
			const fetchImpl = upstream({
				"https://api.feed-the-beast.com/v1/modpacks/public/modpack/96": () =>
					Response.json({
						art: [{ type: "square", url: "https://cdn/ftb.png" }],
						id: 96,
						installs: 10,
						name: "FTB Skies",
						synopsis: "sky",
						versions: [
							{
								id: 1,
								name: "1.0",
								specs: { minimum: 6144, recommended: 8192 },
								targets: [
									{ name: "minecraft", version: "1.21.1" },
									{ name: "neoforge", version: "21.1.1" },
								],
								type: "release",
								updated: 1_700_000_000,
							},
						],
					}),
				"https://api.feed-the-beast.com/v1/modpacks/public/modpack/search":
					() => Response.json({ packs: [96] }),
				"https://api.modrinth.com/v2/search": () =>
					Response.json({
						hits: [
							{
								author: "a",
								categories: ["fabric", "adventure"],
								description: "d",
								downloads: 5,
								project_id: "p1",
								slug: "cobble",
								title: "Cobble",
								versions: ["1.20.1", "1.21.1"],
							},
						],
						total_hits: 1,
					}),
			});
			const { deps, request } = createTestApp({ fetch: fetchImpl });
			const owner = await createUser("packs");
			const server = await createGameServer(owner.id, { planId: "titan" });
			const id = server._id.toString();
			const modrinth = await json<{
				hits: { loaders: string[]; packId: string; gameVersions: string[] }[];
			}>(
				await request(
					owner,
					"GET",
					`/api/servers/${id}/modpacks/search?query=cobble`
				)
			);
			expect(modrinth.hits[0]).toMatchObject({
				gameVersions: ["1.21.1", "1.20.1"],
				loaders: ["fabric"],
				packId: "cobble",
			});
			const cf = await request(
				owner,
				"GET",
				`/api/servers/${id}/modpacks/search?source=curseforge`
			);
			expect(cf.status).toBe(409);
			const ftb = await json<{
				hits: { minMemoryMb: number; packId: string }[];
			}>(
				await request(
					owner,
					"GET",
					`/api/servers/${id}/modpacks/search?source=ftb&query=skies`
				)
			);
			expect(ftb.hits[0]).toMatchObject({ minMemoryMb: 6144, packId: "96" });
			const agent = new FakeAgent(deps.hub, id, {
				handlers: {
					"backup.create": () => ({
						createdAt: Date.now(),
						id: "pre",
						name: "x",
						sizeBytes: 1,
						status: "ready",
					}),
					"config.apply": () => ({ ok: true }),
					"game.reinstall": () => ({ ok: true }),
				},
			});
			await agent.connect();
			const preflight = await json<{
				ok: boolean;
				memory: { requiredMb: number };
			}>(
				await request(owner, "POST", `/api/servers/${id}/modpacks/preflight`, {
					packId: "96",
					source: "ftb",
				})
			);
			expect(preflight).toMatchObject({
				memory: { requiredMb: 6144 },
				ok: true,
			});
			const installed = await request(
				owner,
				"POST",
				`/api/servers/${id}/modpacks/install`,
				{ packId: "96", source: "ftb", wipeData: true }
			);
			expect(installed.status).toBe(200);
			const body = await json<{
				backupId: string;
				variables: Record<string, string>;
			}>(installed);
			expect(body.backupId).toBe("pre");
			expect(body.variables).toMatchObject({
				FTB_MODPACK_ID: "96",
				TYPE: "FTBA",
			});
			expect(
				agent.calls.map((c) => c.method).filter((m) => m !== "console.history")
			).toEqual(["backup.create", "config.apply", "game.reinstall"]);
			const reinstall = agent.calls.find(
				(c) => c.method === "game.reinstall"
			)?.params;
			expect(reinstall).toEqual({ wipeData: true });
			const apply = agent.calls.find((c) => c.method === "config.apply")
				?.params as { config: { env: Record<string, string> } };
			expect(JSON.stringify(apply.config.env)).not.toContain("CF_API_KEY");
			// A small plan fails the memory preflight.
			const small = await createGameServer(owner.id, {
				planId: "spark",
				slug: "mc-small1",
			});
			const refused = await request(
				owner,
				"POST",
				`/api/servers/${small._id}/modpacks/install`,
				{ packId: "96", source: "ftb" }
			);
			expect([409, 503]).toContain(refused.status);
		}
	);

	itMongo("plugins from Spiget resolve the CDN redirect", async () => {
		const fetchImpl = upstream({
			"https://api.spiget.org/v2/resources/1234": () =>
				Response.json({
					downloads: 1,
					external: false,
					file: { size: 20, sizeUnit: "KB" },
					id: 1234,
					name: "Essentials X",
					premium: false,
					tag: "t",
					testedVersions: ["1.21"],
				}),
			"https://api.spiget.org/v2/resources/1234/download": () =>
				Response.redirect(
					"https://cdn.spiget.org/file/spiget-resources/1234.jar",
					302
				),
			"https://api.spiget.org/v2/resources/1234/versions": () =>
				Response.json([{ id: 9, name: "2.0", releaseDate: 1_700_000_000 }]),
			"https://api.spiget.org/v2/search/resources": () =>
				Response.json([
					{
						downloads: 1,
						external: false,
						id: 1234,
						name: "Essentials X",
						premium: false,
						tag: "t",
					},
					{
						downloads: 1,
						external: false,
						id: 5,
						name: "Paid",
						premium: true,
						tag: "t",
					},
				]),
		});
		const { deps, request } = createTestApp({ fetch: fetchImpl });
		const owner = await createUser("plugins");
		const server = await createGameServer(owner.id, {
			variables: new Map([
				["TYPE", "PAPER"],
				["VERSION", "1.21.4"],
			]),
		});
		const id = server._id.toString();
		const search = await json<{
			hits: { projectId: string; source: string }[];
		}>(
			await request(
				owner,
				"GET",
				`/api/servers/${id}/mods/search?source=spiget&query=essentials`
			)
		);
		expect(search.hits).toEqual([
			expect.objectContaining({ projectId: "1234", source: "spiget" }),
		]);
		const agent = new FakeAgent(deps.hub, id, {
			handlers: { "fs.pull": () => ({ ok: true }) },
		});
		await agent.connect();
		const install = await request(
			owner,
			"POST",
			`/api/servers/${id}/mods/install`,
			{ projectId: "1234", source: "spiget" }
		);
		expect(install.status).toBe(200);
		const pull = agent.calls.find((c) => c.method === "fs.pull")?.params as {
			path: string;
			url: string;
		};
		expect(pull.url).toBe(
			"https://cdn.spiget.org/file/spiget-resources/1234.jar"
		);
		expect(pull.path).toBe("plugins/Essentials-X-1234.jar");
		expect((await InstalledModRecord.findOne().lean())?.source).toBe("spiget");
	});

	itMongo("custom domains: add, verify with DNS, limits", async () => {
		const resolver = {
			resolve4: () => Promise.resolve(["9.9.9.9"]),
			resolveCname: () => Promise.resolve(["mc-dom123.play.test."]),
			resolveTxt: () => Promise.resolve([] as string[][]),
		};
		const { request } = createTestApp({
			config: { dnsZone: "play.test" },
			resolver,
		});
		const owner = await createUser("domains");
		const server = await createGameServer(owner.id, { slug: "mc-dom123" });
		const id = server._id.toString();
		const added = await request(owner, "POST", `/api/servers/${id}/domains`, {
			host: "Play.Example.com.",
		});
		expect(added.status).toBe(201);
		const dto = await json<{
			host: string;
			records: { type: string; value: string }[];
			status: string;
		}>(added);
		expect(dto.host).toBe("play.example.com");
		const txt = dto.records.find((r) => r.type === "TXT")?.value ?? "";
		const pending = await json<{ status: string }>(
			await request(
				owner,
				"POST",
				`/api/servers/${id}/domains/play.example.com/verify`
			)
		);
		expect(pending.status).toBe("pending");
		resolver.resolveTxt = () => Promise.resolve([[txt]]);
		const verified = await json<{ status: string }>(
			await request(
				owner,
				"POST",
				`/api/servers/${id}/domains/play.example.com/verify`
			)
		);
		expect(verified.status).toBe("verified");
		const serverDto = await json<{ connectAddress: string }>(
			await request(owner, "GET", `/api/servers/${id}`)
		);
		expect(serverDto.connectAddress).toBe("play.example.com:25565");
		const inside = await request(owner, "POST", `/api/servers/${id}/domains`, {
			host: "x.play.test",
		});
		expect(inside.status).toBe(400);
		const other = await createGameServer(owner.id, { slug: "mc-dom456" });
		const dup = await request(
			owner,
			"POST",
			`/api/servers/${other._id}/domains`,
			{ host: "play.example.com" }
		);
		expect(dup.status).toBe(409);
		expect(
			(
				await request(
					owner,
					"DELETE",
					`/api/servers/${id}/domains/play.example.com`
				)
			).status
		).toBe(200);
	});
});
