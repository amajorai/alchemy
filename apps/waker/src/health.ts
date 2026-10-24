/**
 * `GET /healthz` (v3 H12): a tiny HTTP endpoint for monitors and operators.
 * Answers 200 with the waker's health snapshot while it is healthy (running
 * and polling the control plane), 503 otherwise. Bound to loopback by
 * default (`WAKER_HEALTH_HOST`, `WAKER_HEALTH_PORT`); the waker firewall
 * only opens game ports, so expose it deliberately if a remote monitor
 * needs it.
 */
import type { Server } from "bun";

import type { WakerHealth } from "./waker";

export const HEALTH_PATH = "/healthz";
export const DEFAULT_HEALTH_HOST = "127.0.0.1";
export const DEFAULT_HEALTH_PORT = 9180;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_UNAVAILABLE = 503;

export interface HealthServerOptions {
	hostname?: string;
	/** Static identity included in every answer. */
	identity: () => Record<string, unknown>;
	/** 0 picks a free port (tests). */
	port?: number;
	snapshot: () => WakerHealth;
}

/** Response for one health request (exported for tests). */
export function healthResponse(
	request: Request,
	options: Pick<HealthServerOptions, "identity" | "snapshot">
): Response {
	const { pathname } = new URL(request.url);
	if (pathname !== HEALTH_PATH) {
		return new Response("not found\n", { status: HTTP_NOT_FOUND });
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("method not allowed\n", {
			headers: { allow: "GET, HEAD" },
			status: HTTP_METHOD_NOT_ALLOWED,
		});
	}
	const health = options.snapshot();
	return Response.json(
		{ ...options.identity(), ...health },
		{
			headers: { "cache-control": "no-store" },
			status: health.ok ? HTTP_OK : HTTP_UNAVAILABLE,
		}
	);
}

/** Start the health endpoint; returns the server (call `stop()` on shutdown). */
export function startHealthServer(
	options: HealthServerOptions
): Server<unknown> {
	return Bun.serve({
		fetch: (request) => healthResponse(request, options),
		hostname: options.hostname ?? DEFAULT_HEALTH_HOST,
		port: options.port ?? DEFAULT_HEALTH_PORT,
	});
}
