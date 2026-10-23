import type { BetterAuthInstance } from "evlog/better-auth";
import { createAuthMiddleware } from "evlog/better-auth";
import { createFsDrain } from "evlog/fs";
import { evlog } from "evlog/hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";

import { errorBody, toApiHttpError } from "./lib/errors";
import { createLogger } from "./lib/logger";
import { createAiRoutes } from "./routes/ai";
import { createBackupRoutes } from "./routes/backups";
import { createCatalogRoutes } from "./routes/catalog";
import { createFileRoutes } from "./routes/files";
import { createInviteRoutes } from "./routes/invites";
import { createMemberRoutes } from "./routes/members";
import { createModRoutes } from "./routes/mods";
import { createPlayerRoutes } from "./routes/players";
import { createScheduleRoutes } from "./routes/schedules";
import { createServerRoutes } from "./routes/servers";
import { createSocketRoutes, isAllowedOrigin } from "./routes/socket";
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
const ALLOWED_NATIVE_PROTOCOLS = new Set([
	"exp:",
	new URL(NATIVE_APP_URL).protocol,
]);

/** Build the Hono application (no side effects; boot lives in index.ts). */
export function createApp(deps: AppDeps) {
	const { auth, config } = deps;
	const app = new Hono<AppEnv>();

	app.onError((error, c) => {
		const http = toApiHttpError(error);
		if (http.status >= 500 && http.code === "internal") {
			log.error("unhandled error", {
				error: error instanceof Error ? error.message : String(error),
				method: c.req.method,
				path: c.req.path,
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

	// Agent tunnel and waker API first: no CORS / session middleware there.
	app.route("/", createTunnelRoutes(deps.hub));
	app.route("/", createWakerRoutes(deps));

	app.use(
		evlog({
			drain: config.nodeEnv === "production" ? undefined : createFsDrain(),
		})
	);
	const identifyUser = createAuthMiddleware(
		auth as unknown as BetterAuthInstance,
		{
			exclude: [
				"/api/auth/**",
				"/health",
				"/api/catalog",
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
			allowHeaders: ["Content-Type", "Authorization"],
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

	// CSRF: session cookies are SameSite=None, so reject cross-site
	// state-changing requests. Better Auth checks trustedOrigins on /api/auth/*.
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

	app.on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw));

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
		if (!ALLOWED_NATIVE_PROTOCOLS.has(redirectUrl.protocol)) {
			return c.text("Invalid return URL", 400);
		}
		return c.redirect(redirectUrl.toString(), 302);
	});

	app.get("/health", (c) =>
		c.json({
			agentsConnected: deps.hub.connectedServerIds().length,
			billingMode: config.billingMode,
			ok: true,
			provisioner: config.provisionerDriver,
		})
	);
	app.get("/", (c) => c.text("OK"));

	app.route("/api/catalog", createCatalogRoutes(config));
	app.route("/api/invites", createInviteRoutes(deps));
	// Socket route before the generic server routes (it authenticates itself during the upgrade).
	app.route("/api/servers", createSocketRoutes(deps));
	app.route("/", createAiRoutes(deps));
	app.route("/api/servers", createFileRoutes(deps));
	app.route("/api/servers", createBackupRoutes(deps));
	app.route("/api/servers", createMemberRoutes(deps));
	app.route("/api/servers", createScheduleRoutes(deps));
	app.route("/api/servers", createPlayerRoutes(deps));
	app.route("/api/servers", createModRoutes(deps));
	app.route("/api/servers", createServerRoutes(deps));

	return app;
}

export type App = ReturnType<typeof createApp>;
