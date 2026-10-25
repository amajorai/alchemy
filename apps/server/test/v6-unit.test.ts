import { describe, expect, test } from "bun:test";

import { accountEventOf, CLIENT_IP_HEADER } from "@alchemy/auth";
import type { HealthReadyDto } from "@alchemy/shared/api";
import type { NotificationPayload } from "@alchemy/shared/notifications";
import {
	type PlatformAlert,
	renderPrometheus,
} from "@alchemy/shared/observability";
import { APIError } from "better-auth/api";
import type { DrainContext } from "evlog";

import {
	metricsRouteLabel,
	redactSecretPath,
	withClientIpHeader,
} from "../src/app";
import { logDrainConfig } from "../src/config";
import {
	createLogDrains,
	errorsOnly,
	setActiveLogDrains,
} from "../src/lib/log-drains";
import { DeliveryError, deliver } from "../src/notifications/deliver";
import {
	countFinishedJob,
	countHttpRequest,
	observeWakeToReady,
	resetCounters,
	statusClass,
} from "../src/observability/counters";
import { prepareShutdownReason } from "../src/provisioner/worker";
import {
	metricFamilies,
	metricsTokenMatches,
} from "../src/routes/internal-metrics";
import { accountEventMessage } from "../src/services/account-security";
import { diffAlerts, opsWebhookBody } from "../src/services/platform-watchdog";
import { wakeSourceOf } from "../src/services/power";
import { createTestApp } from "./helpers/app";
import { waitFor } from "./helpers/wait";

const PUBLIC_HOST = () => Promise.resolve(["93.184.216.34"]);
const SLACK_URL = "https://hooks.slack.com/services/T000/B000/XXXX";

function payload(): NotificationPayload {
	return {
		data: {},
		event: "server.crashed",
		id: "out-1",
		message: "The game <crashed> & restarted",
		occurredAt: "2026-10-25T10:00:00.000Z",
		server: { id: "srv1", name: "My <server>" },
		severity: "critical",
		test: false,
		title: "Server crashed: My <server>",
		version: 1,
	};
}

function slackFetch(status: number, body: string) {
	const calls: { body: string; url: string }[] = [];
	const impl = ((url: string, init: RequestInit) => {
		calls.push({ body: String(init.body), url });
		return Promise.resolve(new Response(body, { status }));
	}) as unknown as typeof fetch;
	return { calls, impl };
}

const deps = (impl: typeof fetch) => ({
	email: null,
	fetch: impl,
	resolveHost: PUBLIC_HOST,
	webUrl: "https://app.test",
});

describe("v6 F1 Slack delivery", () => {
	test("posts the escaped Block Kit message and accepts only 200", async () => {
		const ok = slackFetch(200, "ok");
		await deliver(
			deps(ok.impl),
			{ kind: "slack", secret: null, target: SLACK_URL },
			payload()
		);
		expect(ok.calls).toHaveLength(1);
		const body = JSON.parse(ok.calls[0]?.body ?? "{}") as {
			blocks: unknown[];
			text: string;
		};
		expect(body.blocks).toHaveLength(3);
		expect(body.text).toContain("&lt;crashed&gt; &amp; restarted");
		expect(JSON.stringify(body)).toContain(
			"<https://app.test/servers/srv1|Open panel>"
		);

		const accepted = slackFetch(204, "");
		await expect(
			deliver(
				deps(accepted.impl),
				{ kind: "slack", secret: null, target: SLACK_URL },
				payload()
			)
		).rejects.toThrow("HTTP 204");
	});

	test("404 no_service and 410 are permanent; other errors are not", async () => {
		const target = { kind: "slack" as const, secret: null, target: SLACK_URL };
		for (const [status, text] of [
			[404, "no_service"],
			[410, "channel_is_archived"],
		] as const) {
			const error = await deliver(
				deps(slackFetch(status, text).impl),
				target,
				payload()
			).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(DeliveryError);
			expect((error as DeliveryError).permanent).toBe(true);
		}
		const transient = await deliver(
			deps(slackFetch(500, "oops").impl),
			target,
			payload()
		).catch((caught: unknown) => caught);
		expect((transient as DeliveryError).permanent).toBe(false);
		expect((transient as DeliveryError).message).toBe("HTTP 500");
		const notFound = await deliver(
			deps(slackFetch(404, "invalid_token").impl),
			target,
			payload()
		).catch((caught: unknown) => caught);
		expect((notFound as DeliveryError).permanent).toBe(false);
		const limited = await deliver(
			deps(slackFetch(429, "rate_limited").impl),
			target,
			payload()
		).catch((caught: unknown) => caught);
		expect((limited as DeliveryError).retryAfterMs).toBeGreaterThan(0);
	});

	test("keeps the private-address guard", async () => {
		const blocked = slackFetch(200, "ok");
		await expect(
			deliver(
				{
					...deps(blocked.impl),
					resolveHost: () => Promise.resolve(["10.0.0.5"]),
				},
				{ kind: "slack", secret: null, target: SLACK_URL },
				payload()
			)
		).rejects.toBeInstanceOf(DeliveryError);
		expect(blocked.calls).toHaveLength(0);
	});
});

describe("v6 M1 prepareShutdown reasons", () => {
	test("only VM-deleting jobs prepare, network jobs never", () => {
		expect(
			prepareShutdownReason({ action: "hibernate", context: null, scope: null })
		).toBe("hibernate");
		expect(
			prepareShutdownReason({
				action: "hibernate",
				context: { reason: "plan_change" },
				scope: null,
			})
		).toBe("plan_change");
		expect(
			prepareShutdownReason({ action: "destroy", context: null, scope: null })
		).toBe("destroy");
		expect(
			prepareShutdownReason({ action: "redeploy", context: null, scope: null })
		).toBe("redeploy");
		expect(
			prepareShutdownReason({
				action: "redeploy",
				context: null,
				scope: "network",
			})
		).toBeNull();
		expect(
			prepareShutdownReason({ action: "wake", context: null, scope: null })
		).toBeNull();
	});
});

describe("v6 OBS-1 log drains", () => {
	test("production refuses unknown drains and missing variables", () => {
		expect(() =>
			logDrainConfig({ LOG_DRAIN: "axiom,loki" }, "production")
		).toThrow('unknown drain "loki"');
		expect(() => logDrainConfig({ LOG_DRAIN: "sentry" }, "production")).toThrow(
			"sentry needs SENTRY_DSN"
		);
		const warnings: string[] = [];
		const config = logDrainConfig(
			{ AXIOM_DATASET: "d", LOG_DRAIN: "axiom,sentry" },
			"development",
			(message) => warnings.push(message)
		);
		expect(config.kinds).toEqual([]);
		expect(warnings[0]).toContain("axiom needs AXIOM_TOKEN");
		expect(
			logDrainConfig(
				{ LOG_DRAIN: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel" },
				"production"
			).kinds
		).toEqual(["otlp"]);
	});

	test("sentry gets error-level events only; batches flush", async () => {
		const sentry: DrainContext[] = [];
		const otlp: DrainContext[][] = [];
		const drains = createLogDrains(
			{ kinds: ["otlp", "sentry"] },
			{},
			{
				otlp: () => (events) => {
					otlp.push(events);
					return Promise.resolve();
				},
				sentry: () => (ctx) => {
					sentry.push(ctx);
				},
			}
		);
		const event = (level: string) =>
			({ event: { level, timestamp: "now" } }) as unknown as DrainContext;
		await drains.drain?.(event("info"));
		await drains.drain?.(event("error"));
		await drains.flush();
		expect(sentry.map((ctx) => ctx.event.level)).toEqual(["error"]);
		expect(otlp.flat().map((ctx) => ctx.event.level)).toEqual([
			"info",
			"error",
		]);
		expect(createLogDrains({ kinds: [] }, {}).drain).toBeNull();
		const seen: string[] = [];
		await errorsOnly((ctx) => {
			seen.push(String(ctx.event.level));
		})(event("fatal"));
		expect(seen).toEqual(["fatal"]);
	});
});

const HEALTH: HealthReadyDto = {
	agents: { connected: 3, unreachable: 1 },
	draining: false,
	mongo: { latencyMs: 2, ok: true },
	ok: true,
	provisioner: {
		lastTickAt: null,
		oldestQueuedAgeSec: 42,
		queued: 2,
		running: 1,
	},
	scheduler: { lastTickAt: null },
	state: { kind: "local", lastBackupAt: "2026-10-25T09:00:00.000Z" },
	usage: { pendingOlderThan1h: 0 },
	wakers: { fsn1: 4 },
};

describe("v6 OBS-2 metrics", () => {
	test("bearer check is exact", () => {
		const token = "m".repeat(32);
		expect(metricsTokenMatches(`Bearer ${token}`, token)).toBe(true);
		expect(metricsTokenMatches(`bearer ${token}`, token)).toBe(true);
		expect(metricsTokenMatches(`Bearer ${token}x`, token)).toBe(false);
		expect(metricsTokenMatches(`Bearer ${token.slice(1)}`, token)).toBe(false);
		expect(metricsTokenMatches(undefined, token)).toBe(false);
		expect(metricsTokenMatches(token, token)).toBe(false);
	});

	test("renders every platform family with counters and the histogram", () => {
		resetCounters();
		countHttpRequest("GET", "/api/servers", 200);
		countHttpRequest("GET", "/api/servers", 204);
		countFinishedJob("wake", "succeeded");
		observeWakeToReady("fsn1", "waker", 40);
		const text = renderPrometheus(
			metricFamilies({
				alerts: [],
				capacity: [{ ratio: 0.5, resource: "servers" }],
				health: HEALTH,
				now: new Date("2026-10-25T10:00:00.000Z"),
				serversByStatus: { active: 2, hibernated: 5 },
			})
		);
		expect(text).toContain(
			'alchemy_http_requests_total{method="GET",route="/api/servers",status_class="2xx"} 2'
		);
		expect(text).toContain(
			'alchemy_provisioner_jobs_finished_total{kind="wake",result="succeeded"} 1'
		);
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_bucket{location="fsn1",source="waker",le="45"} 1'
		);
		expect(text).toContain(
			'alchemy_wake_to_ready_seconds_bucket{location="fsn1",source="waker",le="30"} 0'
		);
		expect(text).toContain('alchemy_servers{status="hibernated"} 5');
		expect(text).toContain("alchemy_state_backup_age_seconds 3600");
		expect(text).toContain('alchemy_platform_alerts_open{kind="mongo_down"} 0');
		expect(text).toContain('alchemy_capacity_ratio{resource="servers"} 0.5');
		expect(text).toContain(
			'alchemy_waker_last_poll_seconds{location="fsn1"} 4'
		);
		expect(text).toContain("# TYPE alchemy_wake_to_ready_seconds histogram");
		expect(statusClass(503)).toBe("5xx");
		resetCounters();
	});

	test("route labels are bounded", () => {
		expect(metricsRouteLabel("GET", "/api/servers/abc123")).toBe(
			"/api/servers/{id}"
		);
		expect(metricsRouteLabel("POST", "/api/auth/sign-in/email")).toBe(
			"/api/auth/*"
		);
		expect(metricsRouteLabel("GET", "/api/whatever")).toBe("/api/*");
		expect(metricsRouteLabel("GET", "/favicon.ico")).toBe("other");
	});
});

describe("v6 secret-bearing paths are redacted from logs", () => {
	test("redactSecretPath", () => {
		expect(redactSecretPath("/api/auth/reset-password/abc123")).toBe(
			"/api/auth/reset-password/[redacted]"
		);
		expect(redactSecretPath("/api/invites/tok/accept")).toBe(
			"/api/invites/[redacted]/accept"
		);
		expect(redactSecretPath("/api/invites/tok")).toBe(
			"/api/invites/[redacted]"
		);
		expect(redactSecretPath("/api/auth/reset-password")).toBe(
			"/api/auth/reset-password"
		);
		expect(redactSecretPath("/api/servers/x")).toBe("/api/servers/x");
	});

	test("drained events never carry a reset or invite token", async () => {
		const drained: DrainContext[] = [];
		setActiveLogDrains({
			drain: (ctx) => {
				drained.push(ctx);
			},
			flush: () => Promise.resolve(),
			kinds: [],
		});
		try {
			// Outside production the middleware drain carries LOG_DRAIN (in
			// production the global drain does, after the same enrich step).
			const { app } = createTestApp({ config: { nodeEnv: "development" } });
			await app.request(
				"/api/auth/reset-password/SECRETTOKEN?callbackURL=%2Freset"
			);
			await app.request("/api/invites/INVITESECRET/accept", {
				method: "POST",
			});
			await waitFor(() => drained.length >= 2);
			const text = JSON.stringify(drained.map((ctx) => ctx.event));
			expect(text).not.toContain("SECRETTOKEN");
			expect(text).not.toContain("INVITESECRET");
			expect(text).toContain("/api/auth/reset-password/[redacted]");
			expect(JSON.stringify(drained.map((ctx) => ctx.request))).not.toContain(
				"SECRETTOKEN"
			);
		} finally {
			setActiveLogDrains(null);
		}
	});
});

describe("v6 OBS-3 watchdog", () => {
	const alert = (key: string): PlatformAlert => ({
		key,
		kind: "waker_stale",
		message: `${key} is stale`,
		severity: "critical",
	});
	const t0 = new Date("2026-10-25T10:00:00.000Z");

	test("opens, repeats after the interval and resolves", () => {
		const first = diffAlerts({}, [alert("a")], t0, 1000);
		expect(first.notices.map((n) => n.phase)).toEqual(["opened"]);
		const quiet = diffAlerts(
			first.next,
			[alert("a")],
			new Date(t0.getTime() + 500),
			1000
		);
		expect(quiet.notices).toEqual([]);
		expect(quiet.next.a?.openedAt).toBe(t0.toISOString());
		const repeat = diffAlerts(
			quiet.next,
			[alert("a")],
			new Date(t0.getTime() + 1000),
			1000
		);
		expect(repeat.notices.map((n) => n.phase)).toEqual(["repeat"]);
		const resolved = diffAlerts(
			repeat.next,
			[],
			new Date(t0.getTime() + 2000),
			1000
		);
		expect(resolved.notices.map((n) => n.phase)).toEqual(["resolved"]);
		expect(resolved.next).toEqual({});
	});

	test("ops webhook bodies for Slack, Discord and others", () => {
		const notice = {
			alert: alert("waker_stale:fsn1"),
			phase: "opened" as const,
		};
		const slack = opsWebhookBody(SLACK_URL, notice);
		expect(slack.text).toContain("[Alchemy ALERT] waker_stale");
		const discord = opsWebhookBody(
			"https://discord.com/api/webhooks/1/abc",
			notice
		) as { embeds: { title: string }[] };
		expect(discord.embeds[0]?.title).toBe("ALERT: waker_stale");
		expect(opsWebhookBody("https://ops.example.com/hook", notice).phase).toBe(
			"opened"
		);
	});
});

describe("v6 L8 auth plumbing", () => {
	test("the client IP header is replaced by the resolved address", () => {
		const request = new Request("https://api.test/api/auth/sign-in/email", {
			headers: { [CLIENT_IP_HEADER]: "6.6.6.6", "user-agent": "UA" },
			method: "POST",
		});
		expect(
			withClientIpHeader(request, "1.2.3.4").headers.get(CLIENT_IP_HEADER)
		).toBe("1.2.3.4");
		expect(withClientIpHeader(request, "").headers.has(CLIENT_IP_HEADER)).toBe(
			false
		);
	});

	test("audit events from Better Auth requests", () => {
		const user = { user: { id: "u1" } };
		expect(
			accountEventOf({ context: { newSession: user }, path: "/sign-in/email" })
		).toEqual({
			metadata: { method: "password" },
			type: "account.sign_in",
			userId: "u1",
		});
		// 2FA still pending: the plugin removed the session.
		expect(
			accountEventOf({ context: { newSession: null }, path: "/sign-in/email" })
		).toBeNull();
		expect(
			accountEventOf({
				context: { newSession: user, session: null },
				path: "/two-factor/verify-backup-code",
			})?.metadata
		).toEqual({ method: "backup_code" });
		expect(
			accountEventOf({
				context: { newSession: user, session: user },
				path: "/two-factor/verify-totp",
			})?.type
		).toBe("account.two_factor_enabled");
		expect(
			accountEventOf({
				context: { session: user },
				path: "/two-factor/disable",
			})?.type
		).toBe("account.two_factor_disabled");
		expect(
			accountEventOf({
				context: { returned: new APIError("BAD_REQUEST"), session: user },
				path: "/two-factor/disable",
			})
		).toBeNull();
		expect(accountEventMessage("account.sign_in", { method: "totp" })).toBe(
			"Signed in with an authenticator code"
		);
	});

	test("wake sources", () => {
		expect(wakeSourceOf("waker", null)).toBe("waker");
		expect(wakeSourceOf(undefined, null)).toBe("schedule");
		expect(wakeSourceOf(undefined, "u1")).toBe("manual");
	});
});
