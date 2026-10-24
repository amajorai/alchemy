import { describe, expect, test } from "bun:test";
import {
	connectAddress,
	platformHostname,
	toGameServerDto,
	trialDto,
} from "@alchemy/db/dto";
import { API_ROUTES } from "@alchemy/shared/openapi";
import { TRIAL } from "@alchemy/shared/plans";
import {
	AGENT_MAX_PENDING_REQUESTS,
	type GameRuntimeConfig,
} from "@alchemy/shared/protocol";
import { Types } from "mongoose";

import { findApiRoute, requiresSession } from "../src/lib/route-registry";
import { buildRuntimeConfig, sftpActive } from "../src/lib/runtime-config";
import {
	hetznerBackoffMs,
	rateLimitDelayMs,
} from "../src/provisioner/capacity";
import { AlchemyDriver, keepsVmDown } from "../src/provisioner/drivers/alchemy";
import type {
	DriverContext,
	DriverServer,
} from "../src/provisioner/drivers/types";
import { orderClaimCandidates } from "../src/provisioner/queue";
import { publicState, renderBadge } from "../src/routes/public";
import {
	checkDomain,
	type DomainResolver,
	domainRecords,
} from "../src/services/domains";
import { shuffle } from "../src/services/fleet";
import {
	bucketStarts,
	localHour,
	upgradePlanFor,
} from "../src/services/metrics";
import { modpackPreflight } from "../src/services/modpacks";
import { S3Client } from "../src/services/s3";
import { presentedApiKey } from "../src/services/session";
import { TunnelHub } from "../src/tunnel/hub";
import { FeatureMissingError } from "../src/tunnel/rpc";

const HEX_SIGNATURE = /^[a-f0-9]{64}$/;

const CONFIG: GameRuntimeConfig = {
	autoStart: true,
	container: { capAdd: [], pidsLimit: 2048 },
	cpuLimit: 1,
	dataMountPath: "/data",
	env: {},
	fileOwner: "1000:1000",
	gameId: "minecraft-java",
	image: "img",
	memoryLimitMb: 1024,
	ports: [],
	query: "none",
	startedPattern: "Done",
	stopCommand: "stop",
};

describe("v4 route registry", () => {
	test("finds routes and marks session-only ones", () => {
		expect(findApiRoute("GET", "/api/servers/abc/backups")?.path).toBe(
			"/api/servers/{id}/backups"
		);
		expect(
			findApiRoute("DELETE", "/api/servers/abc/members/invites/x")?.path
		).toBe("/api/servers/{id}/members/invites/{inviteId}");
		expect(requiresSession("POST", "/api/account/api-keys")).toBe(true);
		expect(requiresSession("GET", "/api/account/sftp")).toBe(true);
		expect(requiresSession("GET", "/api/admin/fleet")).toBe(true);
		expect(requiresSession("GET", "/api/servers")).toBe(false);
		expect(requiresSession("POST", "/api/ws-ticket")).toBe(false);
		expect(API_ROUTES.length).toBeGreaterThan(100);
	});

	test("API keys come from Bearer agc_ or x-api-key only", () => {
		expect(
			presentedApiKey(new Headers({ authorization: "Bearer agc_abc" }))
		).toBe("agc_abc");
		expect(presentedApiKey(new Headers({ "x-api-key": "agc_xyz" }))).toBe(
			"agc_xyz"
		);
		expect(
			presentedApiKey(new Headers({ authorization: "Bearer session-token" }))
		).toBeNull();
		expect(presentedApiKey(new Headers({ "x-api-key": "nope" }))).toBeNull();
	});
});

describe("v4 tunnel", () => {
	class Socket {
		sent: Record<string, unknown>[] = [];
		send(data: string) {
			this.sent.push(JSON.parse(data));
		}
		close() {
			// noop
		}
	}
	const hello = (features: string[]) =>
		JSON.stringify({
			agentVersion: "t",
			features,
			hostname: "vm",
			protocolVersion: 1,
			publicIpv4: null,
			publicIpv6: null,
			serverId: "s1",
			state: "running",
			type: "hello",
		});

	test("welcome advertises agent-requests; requests are answered", async () => {
		const requests: unknown[] = [];
		const hub = new TunnelHub({
			onDisconnect: () => undefined,
			onEvent: () => undefined,
			onHello: () => Promise.resolve(CONFIG),
			onRequest: (_id, method, params) => {
				requests.push({ method, params });
				return Promise.resolve({ ok: false, reason: "invalid_credentials" });
			},
		});
		const socket = new Socket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello(["agent-requests", "sftp"]));
		expect(socket.sent[0]).toMatchObject({
			controlFeatures: ["agent-requests"],
			type: "welcome",
		});
		await hub.handleMessage(
			conn,
			JSON.stringify({
				id: "r1",
				method: "sftp.auth",
				params: {
					password: "x",
					remoteIp: "1.1.1.1",
					username: "abcdefgh.mc-x1",
				},
				type: "request",
			})
		);
		expect(socket.sent.at(-1)).toEqual({
			id: "r1",
			ok: true,
			result: { ok: false, reason: "invalid_credentials" },
			type: "response",
		});
		await hub.handleMessage(
			conn,
			JSON.stringify({
				id: "r2",
				method: "nope.nope",
				params: {},
				type: "request",
			})
		);
		expect(socket.sent.at(-1)).toMatchObject({
			error: { code: "unsupported" },
			id: "r2",
			ok: false,
		});
		await hub.handleMessage(
			conn,
			JSON.stringify({
				id: "r3",
				method: "sftp.auth",
				params: { bad: 1 },
				type: "request",
			})
		);
		expect(socket.sent.at(-1)).toMatchObject({
			error: { code: "invalid_params" },
			ok: false,
		});
		expect(requests).toHaveLength(1);
	});

	test("too many pending requests answer busy", async () => {
		let release: () => void = () => undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hub = new TunnelHub({
			onDisconnect: () => undefined,
			onEvent: () => undefined,
			onHello: () => Promise.resolve(CONFIG),
			onRequest: async () => {
				await blocked;
				return { ok: false, reason: "rate_limited" };
			},
		});
		const socket = new Socket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello(["agent-requests"]));
		const frame = (id: number) =>
			JSON.stringify({
				id: `r${id}`,
				method: "sftp.auth",
				params: { password: "x", remoteIp: "", username: "u" },
				type: "request",
			});
		const pending: Promise<void>[] = [];
		for (let index = 0; index < AGENT_MAX_PENDING_REQUESTS; index += 1) {
			pending.push(hub.handleMessage(conn, frame(index)));
		}
		await hub.handleMessage(conn, frame(99));
		expect(socket.sent.at(-1)).toMatchObject({
			error: { code: "busy" },
			id: "r99",
		});
		release();
		await Promise.all(pending);
	});

	test("feature-gated RPCs are refused for agents without the feature", async () => {
		const hub = new TunnelHub({
			onDisconnect: () => undefined,
			onEvent: () => undefined,
			onHello: () => Promise.resolve(CONFIG),
		});
		const socket = new Socket();
		const conn = hub.attach("s1", socket, { usedNextToken: false });
		await hub.handleMessage(conn, hello([]));
		await expect(
			hub.call("s1", "world.list", { sizes: false })
		).rejects.toBeInstanceOf(FeatureMissingError);
		expect(hub.featuresOf("s1")).toEqual([]);
	});
});

describe("v4 provisioner", () => {
	const oid = (n: number) =>
		new Types.ObjectId(n.toString(16).padStart(24, "0"));
	test("claim order: per-server heads by priority, runAfter, createdAt", () => {
		const now = new Date("2026-10-24T12:00:00Z");
		const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
		const ordered = orderClaimCandidates(
			[
				{
					_id: oid(1),
					createdAt: at(-10),
					priority: 2,
					runAfter: at(-10),
					serverId: oid(100),
				},
				{
					_id: oid(2),
					createdAt: at(-9),
					priority: 0,
					runAfter: at(-9),
					serverId: oid(100),
				},
				{
					_id: oid(3),
					createdAt: at(-5),
					priority: 0,
					runAfter: at(-5),
					serverId: oid(101),
				},
				{
					_id: oid(4),
					createdAt: at(-4),
					priority: 1,
					runAfter: at(-4),
					serverId: oid(102),
				},
				{
					_id: oid(5),
					createdAt: at(-3),
					priority: 0,
					runAfter: at(5),
					serverId: oid(103),
				},
			],
			now
		);
		// Server 100's head is the fleet job (order within a server is kept).
		expect(ordered.map((c) => c._id.toString())).toEqual(
			[oid(3), oid(4), oid(1)].map(String)
		);
	});

	test("Hetzner 429 delays: Retry-After, RateLimit-Reset, exponential", () => {
		expect(rateLimitDelayMs("status 429 retry-after: 42")).toBe(42_000);
		expect(
			rateLimitDelayMs('"RateLimit-Reset": "1700000060"', 1_700_000_000_000)
		).toBe(60_000);
		expect(rateLimitDelayMs("RateLimit-Reset=30")).toBe(30_000);
		expect(rateLimitDelayMs("plain 429")).toBeNull();
		expect(hetznerBackoffMs(0)).toBe(30_000);
		expect(hetznerBackoffMs(20)).toBe(15 * 60_000);
	});

	const server = (fields: Partial<DriverServer> = {}): DriverServer =>
		({
			_id: { toString: () => "s1" },
			agent: { features: ["sftp"] },
			autoWake: { enabled: true },
			desiredState: "running",
			extraPorts: [
				{
					label: "Geyser (Bedrock)",
					port: 19_132,
					preset: "geyser",
					protocol: "udp",
				},
				{ label: "BlueMap", port: 8100, preset: "bluemap", protocol: "tcp" },
			],
			gameId: "minecraft-java",
			hetzner: {},
			location: "fsn1",
			planId: "ember",
			sftpEnabled: true,
			slug: "mc-abc123",
			status: "active",
			subdomain: "castle",
			trial: null,
			...fields,
		}) as unknown as DriverServer;

	const ctx = (fields: Partial<DriverContext>): DriverContext =>
		({
			action: "redeploy",
			agentToken: "t".repeat(43),
			log: () => undefined,
			scope: null,
			server: server(),
			signal: new AbortController().signal,
			updateServer: () => Promise.resolve(),
			waitForAgent: () => Promise.resolve(true),
			...fields,
		}) as DriverContext;

	test("stack env carries ports, label and SFTP; network jobs keep the state", async () => {
		const driver = new AlchemyDriver({
			controlPlaneUrl: "https://api.test",
			dnsZone: "play.test",
			hcloudToken: "x",
			repoRoot: "/tmp",
			resolveWakerServerId: () => Promise.resolve("4242"),
			sshKeys: null,
		});
		const running = driver.stackEnv(ctx({}));
		expect(running).toMatchObject({
			GS_EXTRA_PORTS: "8100/tcp,19132/udp",
			GS_HOSTNAME_LABEL: "castle",
			GS_RUNNING: "true",
			GS_SFTP_ENABLED: "1",
		});
		const sleeping = ctx({
			scope: "network",
			server: server({ desiredState: "hibernated", status: "hibernated" }),
		});
		expect(keepsVmDown(sleeping)).toBe(true);
		expect(
			driver.stackEnv(sleeping, await driver.wakerFor(sleeping))
		).toMatchObject({
			GS_RUNNING: "false",
			GS_WAKER_SERVER_ID: "4242",
		});
		// Old agents (no "sftp") never get the port; neither do trials.
		expect(
			driver.stackEnv(
				ctx({ server: server({ agent: { features: [] } as never }) })
			).GS_SFTP_ENABLED
		).toBeUndefined();
		const plain = driver.stackEnv(
			ctx({
				server: server({
					extraPorts: [],
					sftpEnabled: false,
					subdomain: undefined,
				}),
			})
		);
		expect(plain.GS_EXTRA_PORTS).toBeUndefined();
		expect(plain.GS_HOSTNAME_LABEL).toBeUndefined();
	});
});

describe("v4 runtime config", () => {
	const base = {
		_id: { toString: () => "65a000000000000000000001" },
		desiredState: "running" as const,
		gameId: "minecraft-java" as const,
		localPort: null,
		planId: "ember" as const,
		variables: new Map<string, string>(),
	};
	test("extra ports are appended; SFTP only for agents with the feature", () => {
		const server = {
			...base,
			extraPorts: [
				{
					label: "Geyser (Bedrock)",
					port: 19_132,
					preset: "geyser" as const,
					protocol: "udp" as const,
				},
			],
			sftpEnabled: true,
			trial: null,
		};
		const old = buildRuntimeConfig(server, { secret: "s".repeat(32) });
		expect(old.ports.at(-1)).toEqual({
			name: "Geyser (Bedrock)",
			port: 19_132,
			protocol: "udp",
			public: true,
		});
		expect(old.sftp).toBeUndefined();
		expect(
			buildRuntimeConfig(server, { features: ["sftp"], secret: "s".repeat(32) })
				.sftp
		).toEqual({
			enabled: true,
			port: 2022,
		});
		expect(
			sftpActive({ sftpEnabled: true, trial: { active: true } as never }, [
				"sftp",
			])
		).toBe(false);
	});

	test("the default config is unchanged for servers without v4 settings", () => {
		const before = buildRuntimeConfig(base, { secret: "s".repeat(32) });
		expect(before.ports.every((port) => port.name === undefined)).toBe(true);
		expect("sftp" in before).toBe(false);
	});
});

describe("v4 DTO", () => {
	const doc = (fields: Record<string, unknown> = {}) =>
		({
			_id: { toString: () => "s1" },
			agent: { buildId: "old" },
			agentConnected: true,
			autoHibernate: { enabled: false, idleMinutes: 60 },
			billing: { mode: "free" },
			createdAt: new Date(0),
			customDomains: [],
			gameId: "minecraft-java",
			ipv4: "1.2.3.4",
			localPort: null,
			location: "fsn1",
			name: "x",
			planId: "spark",
			slug: "mc-abc123",
			status: "hibernated",
			updatedAt: new Date(0),
			variables: new Map(),
			...fields,
		}) as never;

	test("addresses prefer a verified custom domain, then the label", () => {
		expect(
			platformHostname({ slug: "mc-abc123", subdomain: "castle" }, "play.test")
		).toBe("castle.play.test");
		expect(
			connectAddress(doc({ subdomain: "castle" }), { dnsZone: "play.test" })
		).toBe("castle.play.test:25565");
		expect(
			connectAddress(
				doc({
					customDomains: [{ host: "mc.example.com", status: "verified" }],
				}),
				{ dnsZone: "play.test" }
			)
		).toBe("mc.example.com:25565");
	});

	test("trial DTO, forced auto-hibernate and agentOutdated", () => {
		const trial = {
			active: true,
			freeMinutesRemaining: 75,
			lastActiveAt: new Date("2026-10-01T00:00:00Z"),
		};
		const day = 86_400_000;
		const deletionAt = new Date(
			trial.lastActiveAt.getTime() + TRIAL.inactiveDeleteDays * day
		).toISOString();
		const warnedFrom = Date.parse(deletionAt) - TRIAL.deletionWarningDays * day;
		expect(trialDto(doc({ trial }), warnedFrom)).toEqual({
			deletionScheduledAt: deletionAt,
			freeHoursRemaining: 1.2,
		});
		// Before the TRIAL.deletionWarningDays warning the date is not shown yet...
		expect(
			trialDto(doc({ trial }), warnedFrom - 60_000)?.deletionScheduledAt
		).toBeNull();
		// ...unless the owner was already warned.
		expect(
			trialDto(
				doc({ trial: { ...trial, deletionWarnedAt: new Date() } }),
				warnedFrom - 60_000
			)?.deletionScheduledAt
		).toBe(deletionAt);
		const dto = toGameServerDto(doc({ trial }), { agentBuildId: "new" });
		expect(dto.autoHibernate).toEqual({
			enabled: true,
			idleMinutes: TRIAL.idleMinutes,
		});
		expect(dto.agentOutdated).toBe(true);
		expect(toGameServerDto(doc(), {}).agentOutdated).toBeUndefined();
		expect(toGameServerDto(doc()).trial).toBeNull();
	});
});

describe("v4 domains", () => {
	const server = {
		gameId: "minecraft-java" as const,
		ipv4: "1.2.3.4",
		slug: "mc-abc123",
		subdomain: "castle",
	};
	const domain = { host: "play.example.com", verifyToken: "tok" };
	const resolver = (overrides: Partial<DomainResolver>): DomainResolver => ({
		resolve4: () =>
			Promise.reject(Object.assign(new Error("none"), { code: "ENODATA" })),
		resolveCname: () =>
			Promise.reject(Object.assign(new Error("none"), { code: "ENODATA" })),
		resolveTxt: () =>
			Promise.reject(Object.assign(new Error("none"), { code: "ENOTFOUND" })),
		...overrides,
	});

	test("guidance: TXT then CNAME to the slug hostname (never the label)", () => {
		expect(domainRecords(server, domain, "play.test")).toEqual([
			{
				name: "_alchemy-verify.play.example.com",
				type: "TXT",
				value: "alchemy-verify=tok",
			},
			{ name: "play.example.com", type: "CNAME", value: "mc-abc123.play.test" },
		]);
	});

	test("pending without TXT, misconfigured without CNAME, verified with either", async () => {
		expect(
			(await checkDomain(resolver({}), server, domain, "play.test")).status
		).toBe("pending");
		const txt = {
			resolveTxt: () => Promise.resolve([["alchemy-verify=", "tok"]]),
		};
		expect(
			(await checkDomain(resolver(txt), server, domain, "play.test")).status
		).toBe("misconfigured");
		expect(
			(
				await checkDomain(
					resolver({
						...txt,
						resolveCname: () => Promise.resolve(["MC-abc123.Play.Test."]),
					}),
					server,
					domain,
					"play.test"
				)
			).status
		).toBe("verified");
		// A CNAME to the vanity label (releasable, so takeover-prone) is refused.
		const toLabel = await checkDomain(
			resolver({
				...txt,
				resolve4: () => Promise.resolve(["9.9.9.9"]),
				resolveCname: () => Promise.resolve(["castle.play.test"]),
			}),
			server,
			domain,
			"play.test"
		);
		expect(toLabel.status).toBe("misconfigured");
		expect(toLabel.error).toContain("mc-abc123.play.test");
		expect(
			(
				await checkDomain(
					resolver({ ...txt, resolve4: () => Promise.resolve(["1.2.3.4"]) }),
					server,
					domain,
					"play.test"
				)
			).status
		).toBe("verified");
	});
});

describe("v4 public status", () => {
	test("state mapping and an escaped monochrome badge", () => {
		expect(
			publicState({ powerState: "running", status: "active" } as never)
		).toBe("online");
		expect(
			publicState({ powerState: null, status: "hibernated" } as never)
		).toBe("sleeping");
		expect(publicState({ powerState: null, status: "waking" } as never)).toBe(
			"waking"
		);
		const svg = renderBadge("<castle>", "3/20 online", "flat");
		expect(svg).toContain("&lt;castle&gt;");
		expect(svg).not.toContain("<castle>");
		expect(svg).toContain('fill="#000"');
	});
});

describe("v4 metrics + modpacks helpers", () => {
	test("series buckets cover the whole range, aligned like $dateTrunc", () => {
		const to = new Date("2026-10-24T10:07:30Z");
		const from = new Date(to.getTime() - 60 * 60_000);
		const starts = bucketStarts(from, to, 60);
		expect(starts).toHaveLength(61);
		expect(new Date(starts[0] ?? 0).toISOString()).toBe(
			"2026-10-24T09:07:00.000Z"
		);
		expect(new Date(starts.at(-1) ?? 0).toISOString()).toBe(
			"2026-10-24T10:07:00.000Z"
		);
		const day = bucketStarts(
			new Date(to.getTime() - 24 * 3_600_000),
			to,
			5 * 60
		);
		expect(day).toHaveLength(289);
		expect(new Date(day[0] ?? 0).toISOString()).toBe(
			"2026-10-23T10:05:00.000Z"
		);
		expect(
			bucketStarts(new Date(to.getTime() - 30 * 86_400_000), to, 6 * 3600)
				.length
		).toBe(121);
	});

	test("upgrade suggestion and time zones", () => {
		expect(
			upgradePlanFor({
				gameId: "minecraft-java",
				location: "fsn1",
				planId: "spark",
			})
		).not.toBeNull();
		expect(
			upgradePlanFor({
				gameId: "minecraft-java",
				location: "fsn1",
				planId: "titan",
			})
		).toBeNull();
		expect(localHour(new Date("2026-01-01T12:00:00Z"), "Europe/Berlin")).toBe(
			13
		);
		expect(localHour(new Date("2026-01-01T12:00:00Z"), "Not/AZone")).toBe(12);
	});

	test("preflight: memory needs force, disk is always enforced", () => {
		const version = {
			gameVersion: "1.21.1",
			id: "1",
			loader: "neoforge",
			minMemoryMb: 64_000,
			name: "v1",
			publishedAt: null,
			recommendedMemoryMb: null,
			sizeBytes: 100,
			type: "release" as const,
		};
		const base = {
			freeDiskBytes: 10_000,
			gameId: "minecraft-java",
			location: "fsn1" as const,
			planId: "spark" as const,
			version,
		};
		expect(modpackPreflight({ ...base, force: false }).ok).toBe(false);
		expect(modpackPreflight({ ...base, force: true }).ok).toBe(true);
		const full = modpackPreflight({ ...base, force: true, freeDiskBytes: 10 });
		expect(full.ok).toBe(false);
		expect(full.disk.requiredBytes).toBe(300);
		const small = modpackPreflight({
			...base,
			force: false,
			version: { ...version, minMemoryMb: 512 },
		});
		expect(small.ok).toBe(true);
		expect(small.memory.suggestedPlanId).toBeNull();
	});

	test("fleet shuffle keeps every id", () => {
		const ids = Array.from({ length: 50 }, (_, index) => String(index));
		expect([...shuffle(ids)].sort()).toEqual([...ids].sort());
	});
});

describe("v4 S3 presign", () => {
	test("presigned URLs are SigV4 query-signed and stay on the bucket host", async () => {
		const s3 = new S3Client({
			accessKeyId: "AKID",
			bucket: "backups",
			endpoint: "https://fsn1.your-objectstorage.com",
			forcePathStyle: false,
			prefix: "game-backups/",
			region: "fsn1",
			secretAccessKey: "secret",
		});
		const url = new URL(
			await s3.presignUploadPart("game-backups/s/b.tar.gz", "up 1", 3, 600)
		);
		expect(url.host).toBe("backups.fsn1.your-objectstorage.com");
		expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
		expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
		expect(url.searchParams.get("partNumber")).toBe("3");
		expect(url.searchParams.get("uploadId")).toBe("up 1");
		expect(url.searchParams.get("X-Amz-Signature")).toMatch(HEX_SIGNATURE);
	});
});
