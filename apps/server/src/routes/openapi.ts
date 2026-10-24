import { API_ROUTES, buildOpenApiDocument } from "@alchemy/shared/openapi";
import { Hono } from "hono";

import type { AppConfig } from "../config";

/** OpenAPI document version (bumped with the contract). */
export const API_DOCUMENT_VERSION = "4.0.0";

/** `GET /api/openapi.json` (v4 F3, public): built once from the route registry. */
export function createOpenApiRoutes(config: Pick<AppConfig, "publicApiUrl">) {
	const document = buildOpenApiDocument(API_ROUTES, {
		serverUrl: config.publicApiUrl,
		version: API_DOCUMENT_VERSION,
	});
	const body = JSON.stringify(document);
	const app = new Hono();
	app.get("/api/openapi.json", (c) => {
		c.header("Cache-Control", "public, max-age=3600");
		c.header("Content-Type", "application/json; charset=utf-8");
		return c.body(body);
	});
	return app;
}
