import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import {
	API_URL,
	apiPort,
	DOCS_URL,
	MAIL_SINK_URL,
	WEB_MODE,
	WEB_URL,
	webPort,
} from "./config";

/** Emails in this list may open /admin in the e2e stack. */
export const E2E_ADMIN_EMAIL = "e2e-admin@example.com";

const ENV_KEY = /^([A-Z][A-Z0-9_]*)=/;

/** Variable names declared (`KEY=`) in a varlock `.env.schema` or a `.env` file. */
export function envFileKeys(text: string): string[] {
	const keys: string[] = [];
	for (const line of text.split("\n")) {
		const match = ENV_KEY.exec(line.trim());
		if (match?.[1]) {
			keys.push(match[1]);
		}
	}
	return keys;
}

function keysOf(path: string): string[] {
	return existsSync(path) ? envFileKeys(readFileSync(path, "utf8")) : [];
}

/**
 * Child env = the host env without any variable the app's schema declares
 * (so a developer's shell or a CI-wide secret never leaks into the e2e
 * stack), plus `values`. Keys that only a local, git-ignored `.env` sets are
 * shadowed with "" because varlock would otherwise read them from the file.
 */
export function isolatedEnv(options: {
	dotEnvPath: string;
	schemaPath: string;
	values: Record<string, string>;
}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of keysOf(options.schemaPath)) {
		delete env[key];
	}
	for (const key of keysOf(options.dotEnvPath)) {
		env[key] = "";
	}
	return { ...env, ...options.values };
}

function secret(): string {
	return randomBytes(32).toString("hex");
}

/** API env: local provisioner, billing off, e2e seams on, fresh secrets per run. */
export function apiValues(input: {
	caBundlePath: string;
	databaseUrl: string;
	repoRoot: string;
}): Record<string, string> {
	return {
		ADMIN_EMAILS: E2E_ADMIN_EMAIL,
		ADMIN_TOKEN: secret(),
		AGENT_LOG_LEVEL: "info",
		BETTER_AUTH_SECRET: secret(),
		BETTER_AUTH_URL: API_URL,
		BILLING_MODE: "disabled",
		CORS_ORIGIN: WEB_URL,
		DATABASE_URL: input.databaseUrl,
		E2E_MAIL_SINK_URL: `${MAIL_SINK_URL}/`,
		E2E_TEST_ROUTES: "1",
		MAX_SERVERS_PER_USER: "20",
		NODE_ENV: "development",
		// Trusts the stack's self-signed webhook receiver (plus the host's CAs).
		NODE_EXTRA_CA_CERTS: input.caBundlePath,
		NOTIFY_ALLOW_PRIVATE_HOSTS: "1",
		POLAR_PRODUCTS: "{}",
		POLAR_SUCCESS_URL: `${WEB_URL}/success`,
		PORT: String(apiPort),
		PROVISIONER_DRAIN_MS: "0",
		PROVISIONER_DRIVER: "local",
		PUBLIC_API_URL: API_URL,
		PUBLIC_WEB_URL: WEB_URL,
		REPO_ROOT: input.repoRoot,
		TRIAL_ENABLED: "1",
		WAKER_TOKEN: secret(),
	};
}

/** Web env: points the app at the e2e API. */
export function webValues(): Record<string, string> {
	return {
		// Only read at build time by `next build`; `next dev` reads them here.
		ALLOW_LOCAL_DOCS_URL: "1",
		NEXT_PUBLIC_DOCS_URL: DOCS_URL,
		NEXT_PUBLIC_SERVER_URL: API_URL,
		NEXT_PUBLIC_SITE_URL: WEB_URL,
		NEXT_TELEMETRY_DISABLED: "1",
		NODE_ENV: WEB_MODE === "start" ? "production" : "development",
		PORT: String(webPort),
	};
}

/**
 * The env a production web build for the e2e stack needs (the values
 * `next build` inlines), as e2e.yml sets them.
 */
export function productionBuildEnv(): Record<string, string> {
	return {
		ALLOW_LOCAL_DOCS_URL: "1",
		NEXT_PUBLIC_DOCS_URL: DOCS_URL,
		NEXT_PUBLIC_SERVER_URL: API_URL,
		NEXT_PUBLIC_SITE_URL: WEB_URL,
	};
}

/** Shell command that makes the production build `E2E_WEB_MODE=start` serves. */
export function productionBuildCommand(): string {
	const assignments = Object.entries(productionBuildEnv())
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	return `${assignments} bun run --cwd apps/web build`;
}
