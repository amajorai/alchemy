import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import type { PolarClient } from "@alchemy/auth/lib/payments";
import { closeDb, createDb, syncIndexes } from "@alchemy/db";
import { AccountDeletion } from "@alchemy/db/models/account-deletion.model";
import { ActivityLog } from "@alchemy/db/models/activity-log.model";
import { GameServer } from "@alchemy/db/models/game-server.model";
import { PlatformLock } from "@alchemy/db/models/platform-lock.model";
import { ProvisionJob } from "@alchemy/db/models/provision-job.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { TrialAccount } from "@alchemy/db/models/trial-account.model";
import { TrialClaim } from "@alchemy/db/models/trial-claim.model";
import { UsageMinimum } from "@alchemy/db/models/usage-minimum.model";
import { UsageRecord } from "@alchemy/db/models/usage-record.model";
import { WaitlistEntry } from "@alchemy/db/models/waitlist-entry.model";
import { ACCOUNT_DELETION_GRACE_DAYS } from "@alchemy/shared/account-deletion";
import {
	type AccountDto,
	AccountExportDtoSchema,
	CLIENT_CAPABILITIES_HEADER,
	type GameServerDto,
} from "@alchemy/shared/api";
import { LEGAL_VERSION, LegalIndexDtoSchema } from "@alchemy/shared/legal";
import { PLANS, USAGE_MINIMUM_MONTHLY_CENTS } from "@alchemy/shared/plans";
import mongoose from "mongoose";

import { hourBucket, UsageMeter } from "../src/billing/usage";
import { settleUsageMinimums } from "../src/billing/usage-minimum";
import { JobQueue } from "../src/provisioner/queue";
import { ProvisionerWorker } from "../src/provisioner/worker";
import { ServerBus } from "../src/realtime/bus";
import { purgeDueAccountDeletions } from "../src/services/account-deletion";
import { sendRetiredPlanNotices } from "../src/services/maintenance";
import { ServerStore } from "../src/services/server-store";
import {
	createGameServer,
	createTestApp,
	createUser,
	realAuth,
	testConfig,
} from "./helpers/app";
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
			ServerMember.deleteMany({}),
			ActivityLog.deleteMany({}),
			ProvisionJob.deleteMany({}),
			PlatformLock.deleteMany({}),
			TrialAccount.deleteMany({}),
			TrialClaim.deleteMany({}),
			UsageRecord.deleteMany({}),
			UsageMinimum.deleteMany({}),
			WaitlistEntry.deleteMany({}),
			AccountDeletion.deleteMany({}),
			mongoose.connection.collection("user").deleteMany({}),
			mongoose.connection.collection("session").deleteMany({}),
		]);
	}
});

const itMongo = mongoTest(() => mongo);

const json = async <T>(response: Response): Promise<T> =>
	(await response.json()) as T;
const errorOf = async (response: Response) =>
	(
		await json<{ error: { code: string; details?: Record<string, unknown> } }>(
			response
		)
	).error;

const CREATE = {
	acceptEula: true,
	gameId: "minecraft-java",
	location: "fsn1",
	name: "Castle",
	planId: "ember",
} as const;

/** Hetzner API fake: `server_types` with the given stock. */
function hetznerFetch(
	stock: Record<string, Record<string, boolean>>
): typeof fetch {
	return ((input: string | URL) => {
		const url = new URL(String(input));
		const body = url.pathname.endsWith("/server_types")
			? {
					meta: { pagination: { next_page: null } },
					server_types: Object.entries(stock).map(([name, locations]) => ({
						locations: Object.entries(locations).map(
							([location, available]) => ({ available, name: location })
						),
						name,
					})),
				}
			: { meta: { pagination: { next_page: null, total_entries: 0 } } };
		return Promise.resolve(
			new Response(JSON.stringify(body), {
				headers: { "RateLimit-Remaining": "3000" },
			})
		);
	}) as typeof fetch;
}

describe("v5 create rules (B1, B3, B5, B6, B7, B2)", () => {
	itMongo(
		"retired plans, closed regions, EULA and consent are refused",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("rules");
			const retired = await request(owner, "POST", "/api/servers", {
				...CREATE,
				planId: "titan",
			});
			expect(retired.status).toBe(400);
			expect(await errorOf(retired)).toMatchObject({
				code: "plan_not_sellable",
				details: { successorPlanId: "colossus" },
			});
			const closed = await request(owner, "POST", "/api/servers", {
				...CREATE,
				location: "ash",
			});
			expect(closed.status).toBe(409);
			expect(await errorOf(closed)).toMatchObject({
				code: "capacity_unavailable",
				details: { reason: "region_closed" },
			});
			const { acceptEula: _accepted, ...noEula } = CREATE;
			const eula = await request(owner, "POST", "/api/servers", noEula);
			expect(eula.status).toBe(400);
			expect((await errorOf(eula)).code).toBe("eula_required");

			const stranger = await createUser("no-consent", {}, { consent: false });
			const consent = await request(stranger, "POST", "/api/servers", CREATE);
			expect(consent.status).toBe(403);
			expect(await errorOf(consent)).toMatchObject({
				code: "consent_required",
				details: { version: LEGAL_VERSION },
			});
			expect(await GameServer.countDocuments({})).toBe(0);
		}
	);

	itMongo(
		"the add-on is opt-in; trials never get it; EULA acceptance is stored",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("addon");
			const plain = await json<{ server: GameServerDto }>(
				await request(owner, "POST", "/api/servers", CREATE)
			);
			expect(plain.server.staticIp).toBe(false);
			expect(plain.server.autoWake?.enabled).toBe(false);
			expect(plain.server.eula).toMatchObject({
				acceptedBy: owner.id,
				required: false,
			});
			const withIp = await json<{ server: GameServerDto }>(
				await request(owner, "POST", "/api/servers", {
					...CREATE,
					name: "Static",
					staticIp: true,
				})
			);
			expect(withIp.server.staticIp).toBe(true);
			expect(withIp.server.autoWake?.enabled).toBe(true);
			const trial = await request(owner, "POST", "/api/servers", {
				...CREATE,
				name: "Trial",
				planId: "spark",
				staticIp: true,
				trial: true,
			});
			expect(trial.status).toBe(409);
			expect((await errorOf(trial)).code).toBe("static_ip_unavailable");
		}
	);

	itMongo(
		"sold-out stock and account limits refuse before any checkout",
		async () => {
			const soldOut = createTestApp({
				config: { hcloudToken: "token" },
				hetznerFetch: hetznerFetch({
					[PLANS.ember.hetznerServerType]: { fsn1: false, nbg1: true },
				}),
			});
			const owner = await createUser("stock");
			const refused = await soldOut.request(
				owner,
				"POST",
				"/api/servers",
				CREATE
			);
			expect(refused.status).toBe(409);
			expect(await errorOf(refused)).toMatchObject({
				code: "capacity_unavailable",
				details: { location: "fsn1", planId: "ember", reason: "sold_out" },
			});
			const availability = await json<{
				plans: Record<string, string[]>;
				source: string;
			}>(await soldOut.request(null, "GET", "/api/plans/availability"));
			expect(availability.source).toBe("live");
			expect(availability.plans.ember).toEqual(["nbg1"]);
			expect(
				(
					await soldOut.request(owner, "POST", "/api/servers", {
						...CREATE,
						location: "nbg1",
					})
				).status
			).toBe(201);

			const full = createTestApp({ config: { hetznerLimits: { servers: 2 } } });
			await createGameServer(owner.id);
			const limited = await full.request(owner, "POST", "/api/servers", {
				...CREATE,
				name: "Over",
			});
			expect(limited.status).toBe(409);
			expect(await errorOf(limited)).toMatchObject({
				details: { reason: "account_limit" },
			});
		}
	);
});

describe("v5 static IP add-on (B2)", () => {
	itMongo(
		"auto-wake needs the add-on; toggling redeploys the network",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("toggle");
			// Hibernated: a running server restarts instead (v5-followups).
			const server = await createGameServer(owner.id, {
				autoWake: { enabled: false },
				desiredState: "hibernated",
				staticIp: false,
				status: "hibernated",
			});
			const id = server._id.toString();
			const wake = await request(owner, "PATCH", `/api/servers/${id}`, {
				autoWake: { enabled: true },
			});
			expect(wake.status).toBe(409);
			expect((await errorOf(wake)).code).toBe("static_ip_required");
			const on = await json<GameServerDto>(
				await request(owner, "PATCH", `/api/servers/${id}`, {
					autoWake: { enabled: true },
					staticIp: true,
				})
			);
			expect(on.staticIp).toBe(true);
			expect(on.autoWake?.enabled).toBe(true);
			expect(
				await ProvisionJob.countDocuments({
					action: "redeploy",
					scope: "network",
				})
			).toBe(1);
			const off = await json<GameServerDto>(
				await request(owner, "PATCH", `/api/servers/${id}`, { staticIp: false })
			);
			expect(off.staticIp).toBe(false);
			expect(off.autoWake?.enabled).toBe(false);

			// The add-on changes what the owner pays: settings alone is not enough.
			const member = await createUser("member");
			await ServerMember.create({
				invitedBy: owner.id,
				permissions: ["settings"],
				serverId: server._id,
				userId: member.id,
			});
			const denied = await request(member, "PATCH", `/api/servers/${id}`, {
				staticIp: true,
			});
			expect(denied.status).toBe(403);
		}
	);

	itMongo("trial servers never auto-wake", async () => {
		const { request } = createTestApp();
		const owner = await createUser("trial-wake");
		const server = await createGameServer(owner.id, {
			autoWake: { enabled: false },
			planId: "spark",
			trial: { active: true },
		});
		const response = await request(
			owner,
			"PATCH",
			`/api/servers/${server._id.toString()}`,
			{ autoWake: { enabled: true } }
		);
		expect(response.status).toBe(409);
		expect((await errorOf(response)).code).toBe("static_ip_unavailable");
	});

	itMongo(
		"subscription billing buys the add-on through its own checkout",
		async () => {
			const created: unknown[] = [];
			const polar = {
				checkouts: {
					create: (args: unknown) => {
						created.push(args);
						return Promise.resolve({
							id: "chk_ip",
							url: "https://polar.test/ip",
						});
					},
				},
			} as unknown as PolarClient;
			const { request } = createTestApp({
				billingMode: "subscription",
				polar,
				products: { ember: "prod_ember", "static-ip": "prod_ip" },
			});
			const owner = await createUser("sub-ip");
			const server = await createGameServer(owner.id, {
				billing: { mode: "subscription", subscriptionId: "sub_1" },
				staticIp: false,
			});
			const response = await request(
				owner,
				"PATCH",
				`/api/servers/${server._id.toString()}`,
				{ staticIp: true }
			);
			expect(response.status).toBe(402);
			expect(await errorOf(response)).toMatchObject({
				code: "checkout_required",
				details: { addon: "static-ip", checkoutUrl: "https://polar.test/ip" },
			});
			expect(created).toHaveLength(1);
			const fresh = await GameServer.findById(server._id).lean();
			expect(fresh?.billing.staticIpCheckoutId).toBe("chk_ip");
			expect(fresh?.staticIp).toBe(false);
		}
	);
});

describe("v5 EULA (B7) and plan changes (B1)", () => {
	itMongo(
		"pre-v5 Minecraft servers accept the EULA before a user restart",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("eula");
			const server = await createGameServer(owner.id, { eula: undefined });
			await GameServer.updateOne({ _id: server._id }, { $unset: { eula: "" } });
			const id = server._id.toString();
			const before = await json<GameServerDto>(
				await request(owner, "GET", `/api/servers/${id}`)
			);
			expect(before.eula?.required).toBe(true);
			const redeploy = await request(
				owner,
				"POST",
				`/api/servers/${id}/redeploy`
			);
			expect(redeploy.status).toBe(409);
			expect(await errorOf(redeploy)).toMatchObject({
				code: "eula_required",
				details: { eula: { url: "https://aka.ms/MinecraftEULA" } },
			});
			const power = await request(owner, "POST", `/api/servers/${id}/power`, {
				action: "restart",
			});
			expect((await errorOf(power)).code).toBe("eula_required");
			const accepted = await json<GameServerDto>(
				await request(owner, "POST", `/api/servers/${id}/eula`, {
					accept: true,
				})
			);
			expect(accepted.eula).toMatchObject({
				acceptedBy: owner.id,
				required: false,
			});
			expect(
				(await request(owner, "POST", `/api/servers/${id}/redeploy`)).status
			).toBe(200);
		}
	);

	itMongo(
		"retired targets are refused; moving to the successor keeps the Volume",
		async () => {
			const { request } = createTestApp();
			const owner = await createUser("plans");
			const ember = await createGameServer(owner.id, { status: "hibernated" });
			const titan = await request(
				owner,
				"POST",
				`/api/servers/${ember._id.toString()}/plan`,
				{ planId: "titan" }
			);
			expect(titan.status).toBe(400);
			expect(await errorOf(titan)).toMatchObject({
				code: "plan_change_invalid",
				details: { code: "not_sellable" },
			});
			const inferno = await createGameServer(owner.id, {
				hetzner: { volumeGb: 100, volumeId: "9" },
				planId: "inferno",
				status: "hibernated",
			});
			const moved = await request(
				owner,
				"POST",
				`/api/servers/${inferno._id.toString()}/plan`,
				{ planId: "blaze" }
			);
			expect(moved.status).toBe(200);
			expect(await json(moved)).toMatchObject({ apply: "immediate" });
			const activity = await ActivityLog.findOne({
				type: "server.plan_changed",
			}).lean();
			expect(activity?.metadata).toMatchObject({ keepsLargerVolume: true });
		}
	);

	itMongo("owners of retired plans are told once", async () => {
		const sent: string[] = [];
		const owner = await createUser("retired");
		await createGameServer(owner.id, { planId: "titan" });
		await createGameServer(owner.id, { planId: "ember" });
		const deps = {
			config: testConfig(),
			email: {
				send: (message: { to: string }) => {
					sent.push(message.to);
					return Promise.resolve(true);
				},
			},
		};
		expect(await sendRetiredPlanNotices(deps)).toBe(1);
		expect(await sendRetiredPlanNotices(deps)).toBe(0);
		expect(sent).toEqual([owner.email]);
	});
});

describe("v5 legal, waitlist and operator routes", () => {
	itMongo("consent status and re-consent", async () => {
		const { request } = createTestApp();
		const user = await createUser("reconsent", {}, { consent: false });
		const account = await json<AccountDto>(
			await request(user, "GET", "/api/account")
		);
		expect(account.consent).toMatchObject({
			required: true,
			termsVersion: null,
		});
		expect(account.deletion?.state).toBe("none");
		const outdated = await request(user, "POST", "/api/account/consent", {
			version: "2020-01-01",
		});
		expect(outdated.status).toBe(409);
		expect((await errorOf(outdated)).code).toBe("consent_outdated");
		const accepted = await json<AccountDto>(
			await request(user, "POST", "/api/account/consent", {
				version: LEGAL_VERSION,
			})
		);
		expect(accepted.consent).toMatchObject({
			required: false,
			termsVersion: LEGAL_VERSION,
		});
		const legal = LegalIndexDtoSchema.parse(
			await json(await request(null, "GET", "/api/legal"))
		);
		expect(legal.version).toBe(LEGAL_VERSION);
		// The test config runs as production with no placeholders set.
		expect(legal.templateBanner).toBe(true);
	});

	itMongo("waitlist dedupes by email, location and plan", async () => {
		const operator = await createUser("ops");
		const { request } = createTestApp({
			config: { adminEmails: new Set([operator.email]) },
		});
		const join = (body: Record<string, unknown>) =>
			request(null, "POST", "/api/waitlist", body);
		const region = {
			email: " Fan@Example.test ",
			location: "ash",
			reason: "region_coming_soon",
		};
		expect((await join(region)).status).toBe(200);
		expect((await join(region)).status).toBe(200);
		expect(
			(
				await join({
					email: "fan@example.test",
					location: "fsn1",
					planId: "ember",
					reason: "sold_out",
				})
			).status
		).toBe(200);
		const invalid = await join({
			email: "fan@example.test",
			location: "fsn1",
			reason: "region_coming_soon",
		});
		expect(invalid.status).toBe(400);
		expect((await errorOf(invalid)).code).toBe("waitlist_invalid");
		expect(await WaitlistEntry.countDocuments({})).toBe(2);
		const overview = await json<{
			counts: unknown[];
			entries: { email: string }[];
		}>(await request(operator, "GET", "/api/admin/waitlist"));
		expect(overview.entries.every((e) => e.email === "fan@example.test")).toBe(
			true
		);
		expect(overview.counts).toHaveLength(2);
		const stranger = await createUser("stranger");
		expect((await request(stranger, "GET", "/api/admin/waitlist")).status).toBe(
			404
		);
	});

	itMongo("capacity gauge and wake-address quarantine", async () => {
		const operator = await createUser("gauge");
		const { request } = createTestApp({
			config: {
				adminEmails: new Set([operator.email]),
				hetznerLimits: { servers: 10 },
			},
		});
		const owner = await createUser("victim");
		const server = await createGameServer(owner.id, { staticIp: true });
		const gauge = await json<{
			resources: { level: string; resource: string; used: number }[];
		}>(await request(operator, "GET", "/api/admin/capacity"));
		expect(gauge.resources.find((r) => r.resource === "servers")).toMatchObject(
			{
				level: "ok",
				used: 1,
			}
		);
		const id = server._id.toString();
		const quarantined = await json<GameServerDto>(
			await request(operator, "POST", `/api/admin/servers/${id}/quarantine`, {
				reason: "flood",
			})
		);
		expect(quarantined.autoWake?.enabled).toBe(false);
		const patch = await request(owner, "PATCH", `/api/servers/${id}`, {
			autoWake: { enabled: true },
		});
		expect((await errorOf(patch)).code).toBe("quarantined");
		expect(
			(await request(operator, "DELETE", `/api/admin/servers/${id}/quarantine`))
				.status
		).toBe(200);
		expect(
			(
				await request(owner, "PATCH", `/api/servers/${id}`, {
					autoWake: { enabled: true },
				})
			).status
		).toBe(200);
	});
});

describe("v5 account export and deletion (H7)", () => {
	itMongo("export parses against the contract", async () => {
		const { request } = createTestApp();
		const owner = await createUser("export");
		await createGameServer(owner.id);
		const response = await request(owner, "GET", "/api/account/export");
		expect(response.headers.get("content-disposition")).toContain(
			`alchemy-account-${owner.id}.json`
		);
		const body = AccountExportDtoSchema.parse(await response.json());
		expect(body.servers).toHaveLength(1);
		expect(body.account.termsVersion).toBe(LEGAL_VERSION);
	});

	itMongo(
		"deletion tears down, gates the account, can be canceled and purges",
		async () => {
			const { deps, request } = createTestApp();
			const owner = await createUser("leaving");
			const server = await createGameServer(owner.id, { status: "hibernated" });
			const busy = await createGameServer(owner.id, { status: "waking" });
			const mismatch = await request(owner, "POST", "/api/account/deletion", {
				confirmEmail: "someone@else.test",
			});
			expect((await errorOf(mismatch)).code).toBe("confirmation_mismatch");
			const refused = await request(owner, "POST", "/api/account/deletion", {
				confirmEmail: owner.email.toUpperCase(),
			});
			expect(refused.status).toBe(409);
			expect((await errorOf(refused)).code).toBe("servers_busy");
			await GameServer.updateOne(
				{ _id: busy._id },
				{ $set: { status: "active" } }
			);

			const scheduled = await json<{ state: string; purgeAt: string }>(
				await request(owner, "POST", "/api/account/deletion", {
					confirmEmail: owner.email,
					reason: "testing",
				})
			);
			expect(scheduled.state).toBe("scheduled");
			expect(
				await ProvisionJob.countDocuments({
					action: "destroy",
					serverId: server._id,
				})
			).toBe(1);
			const gated = await request(owner, "GET", "/api/servers");
			expect(gated.status).toBe(403);
			expect((await errorOf(gated)).code).toBe("deletion_pending");
			expect((await request(owner, "GET", "/api/account")).status).toBe(200);
			expect((await request(owner, "GET", "/api/account/export")).status).toBe(
				200
			);

			const canceled = await json<{ state: string }>(
				await request(owner, "DELETE", "/api/account/deletion")
			);
			expect(canceled.state).toBe("none");
			expect((await request(owner, "GET", "/api/servers")).status).toBe(200);
			// Teardowns of the first request finished; a new one starts fresh.
			await GameServer.updateMany(
				{ userId: owner.id },
				{ $set: { status: "active" } }
			);

			await request(owner, "POST", "/api/account/deletion", {
				confirmEmail: owner.email,
			});
			const later = new Date(
				Date.now() + (ACCOUNT_DELETION_GRACE_DAYS + 1) * 86_400_000
			);
			// Servers still deleting postpone the purge.
			expect(await purgeDueAccountDeletions(deps, later)).toBe(0);
			await GameServer.updateMany(
				{ userId: owner.id },
				{ $set: { status: "deleted" } }
			);
			expect(await purgeDueAccountDeletions(deps, later)).toBe(1);
			expect(
				await mongoose.connection
					.collection("user")
					.countDocuments({ _id: new mongoose.Types.ObjectId(owner.id) })
			).toBe(0);
			expect(await ActivityLog.countDocuments({ userId: owner.id })).toBe(0);
			const record = await AccountDeletion.findOne({ status: "purged" }).lean();
			expect(record?.email).toBeNull();
		}
	);
});

describe("v5 client gating on REST", () => {
	itMongo("pre-v5 clients see Colossus as Titan", async () => {
		const { request } = createTestApp();
		const owner = await createUser("colossus");
		const server = await createGameServer(owner.id, { planId: "colossus" });
		const path = `/api/servers/${server._id.toString()}`;
		expect(
			(await json<GameServerDto>(await request(owner, "GET", path))).planId
		).toBe("titan");
		const current = await request(owner, "GET", path, undefined, {
			[CLIENT_CAPABILITIES_HEADER]: "plans-v5",
		});
		expect((await json<GameServerDto>(current)).planId).toBe("colossus");
		const catalog = await json<{ plans: { id: string }[] }>(
			await request(null, "GET", "/api/catalog")
		);
		expect(catalog.plans.map((p) => p.id)).not.toContain("colossus");
	});
});

describe("v5 usage metering (B2, H3, minimum)", () => {
	const ingested: {
		events: { metadata: { state: string; minutes: number } }[];
	}[] = [];
	const polar = {
		events: {
			ingest: (args: (typeof ingested)[number]) => {
				ingested.push(args);
				return Promise.resolve({});
			},
		},
	} as unknown as PolarClient;

	itMongo(
		"the add-on is metered; pre-v5 Floating IPs stay free; VM hours round up",
		async () => {
			ingested.length = 0;
			const owner = await createUser("meter");
			const start = hourBucket(new Date()).getTime();
			const withIp = await createGameServer(owner.id, {
				billing: { mode: "usage" },
				staticIp: true,
				status: "hibernated",
			});
			await createGameServer(owner.id, {
				billing: { mode: "usage" },
				status: "hibernated",
			});
			await createGameServer(owner.id, {
				billing: {
					mode: "usage",
					vmRoundUps: [
						{
							createdAt: new Date(start),
							endedAt: new Date(start + 10 * 60_000),
							id: "x:vm:1",
							planId: "ember",
							userId: owner.id,
						},
					],
				},
				status: "deleted",
			});
			const meter = new UsageMeter(polar, start);
			await meter.tick(new Date(start + 5 * 60_000));
			const states = ingested.flatMap((call) =>
				call.events.map((event) => event.metadata.state)
			);
			expect(states.filter((state) => state === "static_ip")).toHaveLength(1);
			const ipRecord = await UsageRecord.findOne({
				serverId: withIp._id,
			}).lean();
			expect(ipRecord?.minutesStaticIp).toBe(5);
			const roundUp = ingested
				.flatMap((call) => call.events)
				.find((event) => event.metadata.state === "running");
			expect(roundUp?.metadata.minutes).toBe(50);
			expect(
				(await GameServer.findOne({ status: "deleted" }).lean())?.billing
					.vmRoundUps
			).toEqual([]);
		}
	);

	itMongo(
		"a waking server waiting for capacity bills Volume time only",
		async () => {
			ingested.length = 0;
			const owner = await createUser("waiting");
			await createGameServer(owner.id, {
				billing: { mode: "usage" },
				status: "waking",
				wakeCapacity: { attempts: 1, notifiedAt: null, since: new Date() },
			});
			const start = hourBucket(new Date()).getTime();
			await new UsageMeter(polar, start).tick(new Date(start + 5 * 60_000));
			const record = await UsageRecord.findOne({}).lean();
			expect(record?.minutesRunning).toBe(0);
			expect(record?.minutesHibernated).toBe(5);
		}
	);

	itMongo("months below the minimum get one shortfall row", async () => {
		const owner = await createUser("small");
		const server = await createGameServer(owner.id, {
			billing: { mode: "usage" },
		});
		await UsageRecord.create({
			minutesHibernated: 0,
			minutesRunning: 60,
			periodStart: new Date("2026-08-10T10:00:00Z"),
			planId: "spark",
			serverId: server._id,
			status: "sent",
			userId: owner.id,
		});
		const now = new Date("2026-09-02T00:00:00Z");
		expect(await settleUsageMinimums(now)).toBe(1);
		expect(await settleUsageMinimums(now)).toBe(0);
		const row = await UsageMinimum.findOne({ userId: owner.id }).lean();
		expect(row?.month).toBe("2026-08");
		expect(row?.shortfallCents).toBe(
			Math.ceil(USAGE_MINIMUM_MONTHLY_CENTS - PLANS.spark.priceHourlyCents)
		);
	});
});

describe("v5 capacity-delayed wakes (B3)", () => {
	itMongo(
		"a sold-out wake waits 5/15/60 min, notifies once, then falls back",
		async () => {
			const owner = await createUser("capacity");
			const server = await createGameServer(owner.id, {
				desiredState: "running",
				status: "waking",
			});
			const serverId = server._id.toString();
			const bus = new ServerBus();
			const store = new ServerStore(bus, { dnsZone: null });
			const queue = new JobQueue();
			const fallbacks: string[] = [];
			const worker = new ProvisionerWorker({
				bus,
				capacity: {
					fallbackServerType: () => Promise.resolve("cpx32"),
					onFallback: (info) => {
						fallbacks.push(info.fallbackType);
						return Promise.resolve();
					},
				},
				driver: {
					name: "local",
					run: () =>
						Promise.reject(
							new Error(
								"hcloud: resource_unavailable: server type cx33 unavailable"
							)
						),
				},
				hub: {
					call: () => Promise.resolve({}),
					disconnect: () => undefined,
					isConnected: () => false,
					waitForConnection: () => Promise.resolve(false),
				} as never,
				queue,
				store,
			});
			await queue.enqueue(serverId, "wake");
			const runOnce = async () => {
				await ProvisionJob.updateMany(
					{ status: "queued" },
					{ $set: { runAfter: new Date(0) } }
				);
				const job = await queue.claimNext(worker.workerId);
				expect(job).not.toBeNull();
				await worker.runJob(job as never, new AbortController().signal);
			};
			const before = Date.now();
			await runOnce();
			let job = await ProvisionJob.findOne({}).lean();
			expect(job?.status).toBe("queued");
			expect(job?.attempts).toBe(0);
			expect(job?.errorClass).toBe("provider_capacity");
			expect(job?.runAfter.getTime()).toBeGreaterThanOrEqual(
				before + 5 * 60_000
			);
			let fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.status).toBe("waking");
			expect(fresh?.wakeCapacity?.attempts).toBe(1);
			for (let i = 0; i < 3; i += 1) {
				await runOnce();
			}
			fresh = await GameServer.findById(serverId).lean();
			expect(fresh?.serverTypeOverride).toBe("cpx32");
			expect(fallbacks).toEqual(["cpx32"]);
			expect(
				await ActivityLog.countDocuments({
					type: "server.wake_failed_capacity",
				})
			).toBe(1);
			job = await ProvisionJob.findOne({}).lean();
			expect(job?.status).toBe("queued");
		}
	);

	itMongo("a hit account limit is not retried", async () => {
		const owner = await createUser("limit");
		const server = await createGameServer(owner.id, { status: "queued" });
		const queue = new JobQueue();
		const bus = new ServerBus();
		const worker = new ProvisionerWorker({
			bus,
			driver: {
				name: "local",
				run: () =>
					Promise.reject(new Error("resource_limit_exceeded: servers")),
			},
			hub: {
				call: () => Promise.resolve({}),
				disconnect: () => undefined,
				isConnected: () => false,
				waitForConnection: () => Promise.resolve(false),
			} as never,
			queue,
			store: new ServerStore(bus, { dnsZone: null }),
		});
		await queue.enqueue(server._id.toString(), "deploy");
		const job = await queue.claimNext(worker.workerId);
		await worker.runJob(job as never, new AbortController().signal);
		const done = await ProvisionJob.findOne({}).lean();
		expect(done?.status).toBe("failed");
		expect(done?.attempts).toBe(1);
	});
});

describe("v5 sign-up consent (B6, real Better Auth)", () => {
	itMongo("email sign-up needs the current terms and stores them", async () => {
		const auth = realAuth(testConfig());
		const signUp = (body: Record<string, unknown>) =>
			auth.handler(
				new Request("https://api.test/api/auth/sign-up/email", {
					body: JSON.stringify({
						email: "new@example.test",
						name: "New",
						password: "correct horse battery",
						...body,
					}),
					headers: {
						"content-type": "application/json",
						origin: "https://app.test",
					},
					method: "POST",
				})
			);
		const missing = await signUp({});
		expect(missing.status).toBe(400);
		expect(await missing.json()).toMatchObject({ code: "consent_required" });
		const outdated = await signUp({
			acceptTerms: true,
			termsVersion: "2020-01-01",
		});
		expect(outdated.status).toBe(400);
		const ok = await signUp({ acceptTerms: true, termsVersion: LEGAL_VERSION });
		expect(ok.status).toBe(200);
		const row = await mongoose.connection
			.collection("user")
			.findOne({ email: "new@example.test" });
		expect(row?.termsVersion).toBe(LEGAL_VERSION);
		expect(row?.termsAcceptedAt).toBeInstanceOf(Date);
		expect(row?.acceptTerms).toBeUndefined();

		// Consent is only written by POST /api/account/consent, never through
		// Better Auth's update-user (v5 B6).
		const cookie = (ok.headers.getSetCookie?.() ?? [])
			.map((value) => value.split(";")[0])
			.join("; ");
		const before = await mongoose.connection
			.collection("user")
			.findOne({ email: "new@example.test" });
		const forged = await auth.handler(
			new Request("https://api.test/api/auth/update-user", {
				body: JSON.stringify({ termsVersion: "2099-01-01" }),
				headers: {
					"content-type": "application/json",
					cookie,
					origin: "https://app.test",
				},
				method: "POST",
			})
		);
		expect(forged.status).toBe(400);
		expect(await forged.json()).toMatchObject({ code: "FIELD_NOT_ALLOWED" });
		const after = await mongoose.connection
			.collection("user")
			.findOne({ email: "new@example.test" });
		expect(after?.termsVersion).toBe(LEGAL_VERSION);
		expect(after?.termsAcceptedAt).toEqual(before?.termsAcceptedAt);
	});
});
