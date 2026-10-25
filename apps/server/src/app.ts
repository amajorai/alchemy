import { CLIENT_IP_HEADER } from "@alchemy/auth";
import { CLIENT_CAPABILITIES_HEADER } from "@alchemy/shared/api";
import { API_KEY_HEADER } from "@alchemy/shared/api-keys";
import type { BetterAuthInstance } from "evlog/better-auth";
import { createAuthMiddleware } from "evlog/better-auth";
import { createFsDrain } from "evlog/fs";
import { evlog } from "evlog/hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import {
	clientCapabilitiesFrom,
	runWithClientCapabilities,
} from "./lib/client-capabilities";
import { clientIp } from "./lib/client-ip";
import { errorBody, toApiHttpError } from "./lib/errors";
import { activeLogDrain, composeDrains } from "./lib/log-drains";
import { createLogger } from "./lib/logger";
import { findApiRoute } from "./lib/route-registry";
import { countHttpRequest } from "./observability/counters";
import { createAccountRoutes } from "./routes/account";
import { createAdminRoutes, createInternalAdminRoutes } from "./routes/admin";
import { createAiRoutes } from "./routes/ai";
import { createBackupRoutes } from "./routes/backups";
import { createCatalogRoutes } from "./routes/catalog";
import { createCrashRoutes } from "./routes/crashes";
import { createE2eRoutes } from "./routes/e2e";
import { createFileRoutes } from "./routes/files";
import { createGameContentRoutes } from "./routes/game-content";
import { createHealthRoutes } from "./routes/health";
import { createInternalMetricsRoutes } from "./routes/internal-metrics";
import { createInviteRoutes } from "./routes/invites";
import { createMemberRoutes } from "./routes/members";
import { createModRoutes } from "./routes/mods";
import { createNotificationRoutes } from "./routes/notifications";
import { createOpenApiRoutes } from "./routes/openapi";
import { createPlatformRoutes } from "./routes/platform";
import { createPlayerRoutes } from "./routes/players";
import { createPublicRoutes } from "./routes/public";
import { createScheduleRoutes } from "./routes/schedules";
import { createServerNetworkRoutes } from "./routes/server-network";
import { createServerRoutes } from "./routes/servers";
import { createSocketRoutes, isAllowedOrigin } from "./routes/socket";
import { createStatusRoutes } from "./routes/status";
import { createWakerRoutes } from "./routes/waker";
import { createTunnelRoutes } from "./tunnel/route";
import type { AppDeps, AppEnv } from "./types";

const log = createLogger("http");

const NATIVE_APP_URL = "alchemy://";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const MIB = 1024 * 1024;
/** Default request body cap; Bun's server-wide cap (~2 GiB) exists only for uploads. */
const DEFAULT_BODY_LIMIT = MIB;
const UPLOAD_PATH = /\/files\/upload$/;
/** Larger bodies: the text editor (5M chars as JSON) and AI chat history. */
const BODY_LIMITS: readonly [RegExp, number][] = [
	[/\/files\/content$/, 32 * MIB],
	[/\/ai$/, 8 * MIB],
];

function bodyLimitFor(path: string): number {
	for (const [pattern, limit] of BODY_LIMITS) {
		if (pattern.test(path)) {
			return limit;
		}
	}
	return DEFAULT_BODY_LIMIT;
}
/** Schemes `/polar/success` may redirect to (Expo Go only outside production). */
export function allowedNativeProtocols(
	config: Pick<AppDeps["config"], "nativeAppOrigins" | "nodeEnv">
): Set<string> {
	const protocols = new Set<string>([new URL(NATIVE_APP_URL).protocol]);
	for (const origin of config.nativeAppOrigins) {
		try {
			protocols.add(new URL(origin).protocol);
		} catch {
			// Not a URL; ignored.
		}
	}
	if (config.nodeEnv !== "production") {
		protocols.add("exp:");
	}
	return protocols;
}

/**
 * v6 L8: hand Better Auth the client address resolved by the trusted-proxy
 * rules (`clientIp`) in {@link CLIENT_IP_HEADER}, replacing anything the
 * client sent. Better Auth reads only that header (rate limits, session
 * IPs, the audit log), never a spoofable `X-Forwarded-For`.
 */
export function withClientIpHeader(request: Request, ip: string): Request {
	const headers = new Headers(request.headers);
	headers.delete(CLIENT_IP_HEADER);
	if (ip) {
		headers.set(CLIENT_IP_HEADER, ip);
	}
	return new Request(request, { headers });
}

/** Bounded `route` label: the registry path, or a coarse area. */
export function metricsRouteLabel(method: string, path: string): string {
	const route = findApiRoute(method, path);
	if (route) {
		return route.path;
	}
	for (const prefix of METRICS_AREAS) {
		if (path === prefix || path.startsWith(`${prefix}/`)) {
			return `${prefix}/*`;
		}
	}
	return "other";
}

/** Unregistered paths are counted per area (bounded label values). */
const METRICS_AREAS = [
	"/api/auth",
	"/agent",
	"/internal",
	"/health",
	"/polar",
	"/api/_test",
	"/api",
] as const;

/** Path segments that carry a live secret (password reset / invite tokens). */
const SECRET_PATH = /^(\/api\/auth\/reset-password|\/api\/invites)\/[^/]+/;

/**
 * v6: replace the token in secret-bearing paths before an event reaches the
 * journal or any log drain (`/api/invites/<token>/accept` →
 * `/api/invites/[redacted]/accept`).
 */
export function redactSecretPath(path: string): string {
	return path.replace(SECRET_PATH, "$1/[redacted]");
}

/** Build the Hono application (no side effects; boot lives in index.ts). */
export function createApp(deps: AppDeps) {
	const { auth, config } = deps;
	const app = new Hono<AppEnv>();
	const nativeProtocols = allowedNativeProtocols(config);

	app.onError((error, c) => {
		const http = toApiHttpError(error);
		if (http.status >= 500 && http.code === "internal") {
			log.error("unhandled error", {
				error: error instanceof Error ? error.message : String(error),
				method: c.req.method,
				path: redactSecretPath(c.req.path),
				stack: error instanceof Error ? error.stack : undefined,
			});
		}
		if (http.status === 429) {
			const retry = (http.details as { retryAfterSeconds?: number } | undefined)
				?.retryAfterSeconds;
			if (retry) {
				c.header("Retry-After", String(retry));
			}
		}
		return c.json(
			errorBody(http.code, http.message, http.details),
			http.status
		);
	});
	app.notFound((c) =>
		c.json(
			errorBody("not_found", `No route for ${c.req.method} ${c.req.path}`),
			404
		)
	);

	// v6 OBS-2: requests by registry route and status class (per instance).
	app.use("*", async (c, next) => {
		await next();
		countHttpRequest(
			c.req.method,
			metricsRouteLabel(c.req.method, c.req.path),
			c.res.status
		);
	});

	// Agent tunnel, waker API and health probes first: no CORS / session
	// middleware there.
	app.route(
		"/",
		createTunnelRoutes(deps.hub, {
			authFailures: deps.limits.authFailures,
			ipBinding: config.agentIpBinding,
		})
	);
	app.route("/", createWakerRoutes(deps));
	app.route("/", createHealthRoutes(deps));
	// v6 OBS-2: Prometheus scrape (404 without METRICS_TOKEN).
	app.route("/", createInternalMetricsRoutes(deps));
	// v4 F4: operator scripts (ADMIN_TOKEN; not mounted without it).
	app.route("/", createInternalAdminRoutes(deps));

	// v5: REST responses are mapped for what the client parses.
	app.use("*", (c, next) =>
		runWithClientCapabilities(
			clientCapabilitiesFrom(c.req.header(CLIENT_CAPABILITIES_HEADER)),
			next
		)
	);
	app.use(
		evlog({
			// Production: the global drain (LOG_DRAIN, v6 OBS-1). Elsewhere the
			// fs drain too (a middleware drain replaces the global one).
			drain:
				config.nodeEnv === "production"
					? undefined
					: composeDrains(createFsDrain(), activeLogDrain()),
			// Runs before the journal output and every drain (global or not).
			enrich: (ctx) => {
				if (typeof ctx.event.path === "string") {
					ctx.event.path = redactSecretPath(ctx.event.path);
				}
				if (ctx.request?.path) {
					ctx.request.path = redactSecretPath(ctx.request.path);
				}
			},
		})
	);
	const identifyUser = createAuthMiddleware(
		auth as unknown as BetterAuthInstance,
		{
			exclude: [
				"/api/auth/**",
				"/health",
				"/health/**",
				"/api/catalog",
				"/api/catalog/**",
				"/api/plans/**",
				"/api/waitlist",
				"/api/legal",
				"/api/openapi.json",
				"/api/status",
				"/api/public/**",
				"/agent/**",
				"/internal/**",
			],
			maskEmail: true,
		}
	);
	app.use("*", async (c, next) => {
		await identifyUser(c.get("log"), c.req.raw.headers, c.req.path);
		await next();
	});
	app.use(
		"/*",
		cors({
			allowHeaders: [
				"Content-Type",
				"Authorization",
				API_KEY_HEADER,
				CLIENT_CAPABILITIES_HEADER,
			],
			allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
			credentials: true,
			exposeHeaders: [
				"Content-Disposition",
				"Content-Length",
				"Retry-After",
				"X-File-Size",
				"set-auth-token",
			],
			maxAge: 600,
			origin: config.corsOrigins,
		})
	);

	// CSRF: session cookies are SameSite=Lax (v3 H14; None when configured
	// for cross-site deployments), and Lax still sends them on same-site
	// subdomain requests, so reject state-changing requests from other
	// origins. Better Auth checks trustedOrigins on /api/auth/*.
	app.use("*", async (c, next) => {
		if (
			!(
				SAFE_METHODS.has(c.req.method) || c.req.path.startsWith("/api/auth/")
			) &&
			c.req.header("sec-fetch-site") !== "same-origin" &&
			!isAllowedOrigin(c.req.header("origin"), config.corsOrigins)
		) {
			return c.json(errorBody("forbidden", "Origin not allowed"), 403);
		}
		await next();
	});

	// Small body limit everywhere except the streaming upload route, which
	// pre-checks Content-Length and is capped by Bun's maxRequestBodySize.
	app.use("*", (c, next) => {
		if (c.req.method === "POST" && UPLOAD_PATH.test(c.req.path)) {
			return next();
		}
		return bodyLimit({
			maxSize: bodyLimitFor(c.req.path),
			onError: (ctx) =>
				ctx.json(errorBody("too_large", "Request body too large"), 413),
		})(c, next);
	});

	// v4 F3: API keys are managed through /api/account/api-keys (scope
	// validation, limits); the plugin's own HTTP endpoints stay closed.
	app.all("/api/auth/api-key/*", (c) =>
		c.json(errorBody("not_found", "Not found"), 404)
	);
	app.on(["POST", "GET"], "/api/auth/*", (c) =>
		auth.handler(withClientIpHeader(c.req.raw, clientIp(c)))
	);

	app.get("/polar/success", (c) => {
		const requestUrl = new URL(c.req.url);
		const returnUrl =
			requestUrl.searchParams.get("returnUrl") || NATIVE_APP_URL;
		let redirectUrl: URL;
		try {
			redirectUrl = new URL(returnUrl);
		} catch {
			return c.text("Invalid return URL", 400);
		}
		if (!nativeProtocols.has(redirectUrl.protocol)) {
			return c.text("Invalid return URL", 400);
		}
		return c.redirect(redirectUrl.toString(), 302);
	});

	app.get("/", (c) => c.text("OK"));

	app.route("/api/catalog", createCatalogRoutes(config, deps.versions));
	// v5: plan stock, waitlist, legal index (public); e2e seams (tests only).
	app.route("/", createPlatformRoutes(deps));
	app.route("/", createE2eRoutes(deps));
	app.route("/", createOpenApiRoutes(config));
	// v6 L12: public platform status.
	app.route("/", createStatusRoutes(deps));
	app.route("/", createPublicRoutes(deps));
	app.route("/", createAccountRoutes(deps));
	app.route("/api/admin", createAdminRoutes(deps));
	app.route("/api/invites", createInviteRoutes(deps));
	// Socket route before the generic server routes (it authenticates itself during the upgrade).
	app.route("/api/servers", createSocketRoutes(deps));
	app.route("/", createAiRoutes(deps));
	app.route("/api/servers", createFileRoutes(deps));
	app.route("/api/servers", createBackupRoutes(deps));
	// v7 P1: crash incidents.
	app.route("/api/servers", createCrashRoutes(deps));
	app.route("/api/servers", createMemberRoutes(deps));
	app.route("/api/servers", createScheduleRoutes(deps));
	app.route("/api/servers", createPlayerRoutes(deps));
	app.route("/api/servers", createModRoutes(deps));
	app.route("/api/servers", createNotificationRoutes(deps));
	app.route("/api/servers", createServerNetworkRoutes(deps));
	app.route("/api/servers", createGameContentRoutes(deps));
	app.route("/api/servers", createServerRoutes(deps));

	return app;
}

export type App = ReturnType<typeof createApp>;
