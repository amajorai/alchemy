import { describe, expect, test } from "bun:test";

import {
	ACCOUNT_AUDIT_EVENT_TYPES,
	type AccountAuditEntryDto,
	AccountAuditQuerySchema,
	AccountSessionDtoSchema,
	AUDIT_CSV_COLUMNS,
	auditCsv,
	csvCell,
	describeUserAgent,
	ForgotPasswordInputSchema,
	PASSWORD_MIN_LENGTH,
	ResetPasswordInputSchema,
	sessionClientOf,
	TotpCodeSchema,
} from "./account-security";
import {
	AccountDtoSchema,
	ActivityEntryDtoSchema,
	type HealthReadyDto,
} from "./api";
import { AgentInfoSchema, SNAT_CHAIN, SNAT_ENV_KEY } from "./fleet";
import {
	DELIVERABLE_NOTIFICATION_KINDS,
	escapeSlackText,
	type NotificationPayload,
	slackMessageFromPayload,
} from "./notifications";
import {
	Histogram,
	LOG_DRAIN_ENV,
	PLATFORM_METRICS,
	PlatformStatusDtoSchema,
	parseLogDrains,
	platformAlertsFromHealth,
	platformStatusFromHealth,
	renderPrometheus,
	WAKE_TO_READY_BUCKETS_SECONDS,
} from "./observability";
import { API_ROUTES, V6_ROUTES } from "./openapi";
import {
	AGENT_FEATURES,
	AgentHealthEventSchema,
	AgentToControlMessageSchema,
	PrepareShutdownResultSchema,
	RPC_METHOD_FEATURES,
	RpcMethods,
} from "./protocol";

const METRIC_NAME = /^alchemy_[a-z0-9_]+$/;
const NOW = new Date("2026-10-25T12:00:00.000Z");

function health(overrides: Partial<HealthReadyDto> = {}): HealthReadyDto {
	return {
		agents: { connected: 3, unreachable: 0 },
		draining: false,
		mongo: { latencyMs: 2, ok: true },
		ok: true,
		provisioner: {
			lastTickAt: NOW.toISOString(),
			oldestQueuedAgeSec: null,
			queued: 0,
			running: 0,
		},
		scheduler: { lastTickAt: NOW.toISOString() },
		state: { kind: "s3", lastBackupAt: "2026-10-25T03:00:00.000Z" },
		usage: { pendingOlderThan1h: 0 },
		wakers: { fsn1: 4 },
		...overrides,
	};
}

describe("v6 M1 prepareShutdown", () => {
	test("both host methods are gated by the prepare-shutdown feature", () => {
		expect(AGENT_FEATURES).toContain("prepare-shutdown");
		expect(RPC_METHOD_FEATURES["host.prepareShutdown"]).toBe(
			"prepare-shutdown"
		);
		expect(RPC_METHOD_FEATURES["host.cancelShutdown"]).toBe("prepare-shutdown");
	});

	test("params default to unmount and the result is reported per step", () => {
		const params = RpcMethods["host.prepareShutdown"].params.parse({
			reason: "hibernate",
		});
		expect(params).toEqual({ reason: "hibernate", unmount: true });
		expect(
			RpcMethods["host.prepareShutdown"].params.safeParse({ reason: "nap" })
				.success
		).toBe(false);
		expect(
			PrepareShutdownResultSchema.parse({
				durationMs: 1200,
				ok: true,
				stoppedGame: true,
				synced: true,
				unmounted: false,
			}).unmounted
		).toBe(false);
	});
});

describe("v6 H1 SNAT status", () => {
	test("hello, health and AgentInfo accept snat and stay valid without it", () => {
		const hello = {
			agentVersion: "1.0.0",
			hostname: "gs-1",
			protocolVersion: 1,
			publicIpv4: "203.0.113.5",
			publicIpv6: null,
			serverId: "s1",
			state: "running",
			type: "hello",
		};
		expect(AgentToControlMessageSchema.safeParse(hello).success).toBe(true);
		expect(
			AgentToControlMessageSchema.safeParse({ ...hello, snat: "active" })
				.success
		).toBe(true);
		expect(
			AgentHealthEventSchema.parse({
				egress: "active",
				event: "health",
				sftp: null,
				snat: "off",
			}).snat
		).toBe("off");
		expect(
			AgentInfoSchema.safeParse({
				buildId: null,
				connectedAt: NOW.toISOString(),
				egress: null,
				egressCheckedAt: null,
				features: [],
				hostname: "gs-1",
				protocolVersion: 1,
				version: "1",
			}).success
		).toBe(true);
		expect(SNAT_ENV_KEY).toBe("ALCHEMY_SNAT_IPV4");
		expect(SNAT_CHAIN).toBe("ALCHEMY-SNAT");
	});
});

describe("v6 F1 Slack", () => {
	const payload: NotificationPayload = {
		data: {},
		event: "server.crashed",
		id: "d1",
		message: "Crashed <!channel> & restarted",
		occurredAt: NOW.toISOString(),
		server: { id: "s1", name: "My <server>" },
		severity: "critical",
		test: false,
		title: "Server crashed",
		version: 1,
	};

	test("slack is deliverable", () => {
		expect(DELIVERABLE_NOTIFICATION_KINDS).toContain("slack");
	});

	test("user text is escaped and the panel link is optional", () => {
		expect(escapeSlackText("<a&b>")).toBe("&lt;a&amp;b&gt;");
		const message = slackMessageFromPayload(payload, {
			panelUrl: "https://app.example.com/servers/s1",
		});
		const serialized = JSON.stringify(message);
		expect(serialized).not.toContain("<!channel>");
		expect(serialized).toContain("&lt;!channel&gt;");
		expect(serialized).toContain("My &lt;server&gt;");
		expect(serialized).toContain(
			"<https://app.example.com/servers/s1|Open panel>"
		);
		expect(message.text).toContain("Server crashed");
		expect(
			JSON.stringify(slackMessageFromPayload({ ...payload, test: true }))
		).toContain("[test]");
	});
});

describe("v6 U6/L8 account security", () => {
	test("password reset inputs", () => {
		expect(
			ForgotPasswordInputSchema.parse({ email: " A@Example.COM " }).email
		).toBe("a@example.com");
		const password = "x".repeat(PASSWORD_MIN_LENGTH);
		expect(
			ResetPasswordInputSchema.safeParse({
				confirmPassword: password,
				newPassword: password,
				token: "t",
			}).success
		).toBe(true);
		expect(
			ResetPasswordInputSchema.safeParse({
				confirmPassword: `${password}!`,
				newPassword: password,
				token: "t",
			}).success
		).toBe(false);
		expect(
			ResetPasswordInputSchema.safeParse({
				confirmPassword: "short",
				newPassword: "short",
				token: "t",
			}).success
		).toBe(false);
	});

	test("TOTP codes accept spaces and need six digits", () => {
		expect(TotpCodeSchema.parse("123 456")).toBe("123456");
		expect(TotpCodeSchema.safeParse("12345").success).toBe(false);
		expect(TotpCodeSchema.safeParse("12345a").success).toBe(false);
	});

	test("user agents are described without leaking versions", () => {
		const chromeMac =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
		const edgeWin =
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0";
		const firefoxLinux =
			"Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0";
		const safariIos =
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
		const expo = "Expo/1017 CFNetwork/1568.100.1 Darwin/24.0.0";
		expect(describeUserAgent(chromeMac)).toBe("Chrome on macOS");
		expect(describeUserAgent(edgeWin)).toBe("Edge on Windows");
		expect(describeUserAgent(firefoxLinux)).toBe("Firefox on Linux");
		expect(describeUserAgent(safariIos)).toBe("Safari on iOS");
		expect(describeUserAgent(expo)).toBe("Alchemy app");
		expect(describeUserAgent(null)).toBe("Unknown device");
		expect(sessionClientOf(expo)).toBe("native");
		expect(sessionClientOf(safariIos)).toBe("web");
		expect(sessionClientOf(null)).toBe("unknown");
	});

	test("session DTOs never carry the token", () => {
		const parsed = AccountSessionDtoSchema.parse({
			client: "web",
			createdAt: NOW.toISOString(),
			current: true,
			device: "Chrome on macOS",
			expiresAt: NOW.toISOString(),
			id: "sess1",
			ipAddress: "198.51.100.7",
			lastActiveAt: NOW.toISOString(),
			token: "secret",
			userAgent: null,
		});
		expect("token" in parsed).toBe(false);
	});

	test("ip, userAgent and security are optional additions", () => {
		const entry = {
			createdAt: NOW.toISOString(),
			id: "a1",
			message: "Started",
			metadata: {},
			type: "power.start",
			userId: "u1",
		};
		expect(ActivityEntryDtoSchema.safeParse(entry).success).toBe(true);
		expect(
			ActivityEntryDtoSchema.parse({
				...entry,
				ip: "198.51.100.7",
				userAgent: "curl/8",
			}).ip
		).toBe("198.51.100.7");
		const account = {
			isAdmin: false,
			trial: {
				eligible: false,
				exhausted: false,
				freeHours: 12,
				reason: null,
				usedHours: 0,
			},
			user: { email: "a@b.c", emailVerified: true, id: "u1", name: "A" },
		};
		const withSecurity = {
			...account,
			security: { backupCodesRemaining: 10, twoFactorEnabled: true },
		};
		// The trial shape is owned by plans.ts; only check `security` here.
		const security = AccountDtoSchema.shape.security.parse(
			withSecurity.security
		);
		expect(security?.twoFactorEnabled).toBe(true);
		expect(AccountDtoSchema.shape.security.parse(undefined)).toBeUndefined();
	});

	test("audit query defaults and limits", () => {
		expect(AccountAuditQuerySchema.parse({})).toEqual({
			format: "json",
			limit: 100,
		});
		expect(AccountAuditQuerySchema.safeParse({ limit: "501" }).success).toBe(
			false
		);
		expect(
			AccountAuditQuerySchema.safeParse({ before: "yesterday" }).success
		).toBe(false);
		expect(ACCOUNT_AUDIT_EVENT_TYPES).toContain("account.two_factor_enabled");
	});

	test("CSV cells are quoted and formula-guarded", () => {
		expect(csvCell(null)).toBe("");
		expect(csvCell("plain")).toBe("plain");
		expect(csvCell('a,"b"')).toBe('"a,""b"""');
		expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
		expect(csvCell("-1+1,x")).toBe(`"'-1+1,x"`);
		const entry: AccountAuditEntryDto = {
			actor: { email: "a@b.c", id: "u1", name: "A" },
			actorType: "user",
			createdAt: NOW.toISOString(),
			id: "e1",
			ip: "198.51.100.7",
			keyId: null,
			message: "Enabled two-factor authentication",
			metadata: {},
			serverId: null,
			serverName: null,
			type: "account.two_factor_enabled",
			userAgent: "Mozilla/5.0, test",
		};
		const csv = auditCsv([entry]);
		const lines = csv.split("\r\n");
		expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
		expect(lines[1]).toBe(
			`${NOW.toISOString()},account.two_factor_enabled,Enabled two-factor authentication,,,user,u1,a@b.c,,198.51.100.7,"Mozilla/5.0, test"`
		);
		expect(csv.endsWith("\r\n")).toBe(true);
		expect(auditCsv([])).toBe(`${AUDIT_CSV_COLUMNS.join(",")}\r\n`);
	});
});

describe("v6 OBS observability", () => {
	test("log drains parse, dedupe and report missing env", () => {
		expect(parseLogDrains({})).toEqual({ kinds: [], missing: [], unknown: [] });
		expect(parseLogDrains({ [LOG_DRAIN_ENV.drain]: "none" }).kinds).toEqual([]);
		const config = parseLogDrains({
			AXIOM_TOKEN: "x",
			[LOG_DRAIN_ENV.drain]: "Axiom, otlp,otlp,datadog",
		});
		expect(config.kinds).toEqual(["axiom", "otlp"]);
		expect(config.unknown).toEqual(["datadog"]);
		expect(config.missing).toEqual([
			{ env: "AXIOM_DATASET", kind: "axiom" },
			{ env: "OTEL_EXPORTER_OTLP_ENDPOINT", kind: "otlp" },
		]);
	});

	test("Prometheus text format with HELP/TYPE, escaping and histograms", () => {
		const histogram = new Histogram(WAKE_TO_READY_BUCKETS_SECONDS);
		histogram.observe(20);
		histogram.observe(100);
		histogram.observe(5000);
		histogram.observe(Number.NaN);
		const text = renderPrometheus([
			{
				name: "alchemy_wake_to_ready_seconds",
				samples: histogram.samples({ location: "fsn1", source: "waker" }),
			},
			{
				name: "alchemy_servers",
				samples: [{ labels: { status: 'we"ird\n' }, value: 2 }],
			},
		]);
		const lines = text.trimEnd().split("\n");
		expect(lines[0]).toBe(
			`# HELP alchemy_servers ${PLATFORM_METRICS.alchemy_servers.help}`
		);
		expect(lines[1]).toBe("# TYPE alchemy_servers gauge");
		expect(lines[2]).toBe('alchemy_servers{status="we\\"ird\\n"} 2');
		expect(text).toContain("# TYPE alchemy_wake_to_ready_seconds histogram");
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_bucket{location="fsn1",source="waker",le="15"} 0'
		);
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_bucket{location="fsn1",source="waker",le="30"} 1'
		);
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_bucket{location="fsn1",source="waker",le="+Inf"} 3'
		);
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_sum{location="fsn1",source="waker"} 5120'
		);
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_count{location="fsn1",source="waker"} 3'
		);
		expect(text.endsWith("\n")).toBe(true);
	});

	test("metric names follow Prometheus conventions", () => {
		for (const [name, definition] of Object.entries(PLATFORM_METRICS)) {
			expect(name).toMatch(METRIC_NAME);
			if (definition.type === "counter") {
				expect(name.endsWith("_total")).toBe(true);
			}
		}
	});

	test("a healthy report has no alerts and is operational", () => {
		expect(platformAlertsFromHealth(health(), { now: NOW })).toEqual([]);
		const status = platformStatusFromHealth(health(), { now: NOW });
		expect(status.status).toBe("operational");
		expect(status.components.map((c) => c.id)).toEqual([
			"api",
			"provisioning",
			"wake",
		]);
		expect(PlatformStatusDtoSchema.safeParse(status).success).toBe(true);
	});

	test("stale and missing wakers alert and degrade wake", () => {
		const report = health({ wakers: { fsn1: 4, hel1: 900 } });
		const alerts = platformAlertsFromHealth(report, {
			expectedWakerLocations: ["fsn1", "nbg1"],
			now: NOW,
		});
		expect(alerts.map((a) => a.key)).toEqual([
			"waker_stale:hel1",
			"waker_stale:nbg1",
		]);
		expect(
			platformStatusFromHealth(report, { now: NOW }).components[2]
		).toEqual({ id: "wake", label: "Wake on connect", status: "degraded" });
		expect(
			platformStatusFromHealth(health({ wakers: { fsn1: 900 } }), { now: NOW })
				.status
		).toBe("outage");
	});

	test("backlogs, stale backups and mongo outages", () => {
		const report = health({
			ok: false,
			provisioner: {
				lastTickAt: NOW.toISOString(),
				oldestQueuedAgeSec: 3600,
				queued: 7,
				running: 1,
			},
			state: { kind: "s3", lastBackupAt: "2026-10-23T00:00:00.000Z" },
			usage: { pendingOlderThan1h: 2 },
		});
		expect(
			platformAlertsFromHealth(report, { now: NOW }).map((a) => a.kind)
		).toEqual([
			"not_ready",
			"provisioner_backlog",
			"usage_backlog",
			"state_backup_stale",
		]);
		expect(
			platformStatusFromHealth(report, { now: NOW }).components[1]?.status
		).toBe("degraded");
		const down = health({ mongo: { latencyMs: null, ok: false }, ok: false });
		expect(platformAlertsFromHealth(down, { now: NOW })).toEqual([
			{
				key: "mongo_down",
				kind: "mongo_down",
				message: "The API cannot reach MongoDB.",
				severity: "critical",
			},
		]);
		expect(platformStatusFromHealth(down, { now: NOW }).status).toBe("outage");
		expect(
			platformAlertsFromHealth({ ...down, draining: true }, { now: NOW })
		).toEqual([]);
	});

	test("a draining instance does not show provisioning as degraded", () => {
		const draining = health({ draining: true, ok: false });
		expect(platformStatusFromHealth(draining, { now: NOW }).status).toBe(
			"operational"
		);
		const backlog = health({
			draining: true,
			ok: false,
			provisioner: {
				lastTickAt: NOW.toISOString(),
				oldestQueuedAgeSec: 3600,
				queued: 7,
				running: 1,
			},
		});
		expect(
			platformStatusFromHealth(backlog, { now: NOW }).components[1]?.status
		).toBe("degraded");
		expect(
			platformStatusFromHealth(health({ ok: false }), { now: NOW })
				.components[1]?.status
		).toBe("degraded");
	});
});

describe("v6 route registry", () => {
	test("V6 routes are listed and mounted in API_ROUTES", () => {
		expect(V6_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /api/status",
			"GET /api/account/sessions",
			"DELETE /api/account/sessions/{sessionId}",
			"POST /api/account/sessions/revoke-others",
			"GET /api/account/audit",
		]);
		for (const route of V6_ROUTES) {
			expect(route.since).toBe("v6");
			expect(API_ROUTES).toContain(route);
		}
	});
});
