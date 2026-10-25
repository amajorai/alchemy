import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Addresses of the e2e stack, shared by the stack launcher (`src/stack/main.ts`)
 * and the Playwright workers. Ports are fixed (env-overridable) because the
 * production web build inlines `NEXT_PUBLIC_SERVER_URL` at build time: a web
 * build made for e2e must know the API port in advance.
 */

const DEFAULT_API_PORT = 3100;
const DEFAULT_WEB_PORT = 3101;
const DEFAULT_MAIL_SINK_PORT = 3102;
const DEFAULT_HOOK_PORT = 3103;
const TRAILING_SLASHES = /\/+$/;

function port(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") {
		return fallback;
	}
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 65_535) {
		throw new Error(`${name} must be a TCP port, got "${raw}"`);
	}
	return value;
}

export type WebMode = "dev" | "start";

function webMode(): WebMode {
	const raw = (process.env.E2E_WEB_MODE ?? "dev").trim().toLowerCase();
	if (raw === "dev" || raw === "start") {
		return raw;
	}
	throw new Error(`E2E_WEB_MODE must be "dev" or "start", got "${raw}"`);
}

export const E2E_PACKAGE_ROOT = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	".."
);
export const REPO_ROOT = resolve(E2E_PACKAGE_ROOT, "..", "..");

export const apiPort = port("E2E_API_PORT", DEFAULT_API_PORT);
export const webPort = port("E2E_WEB_PORT", DEFAULT_WEB_PORT);
export const mailSinkPort = port("E2E_MAIL_SINK_PORT", DEFAULT_MAIL_SINK_PORT);
export const hookPort = port("E2E_HOOK_PORT", DEFAULT_HOOK_PORT);

export const API_URL = `http://localhost:${apiPort}`;
export const WEB_URL = `http://localhost:${webPort}`;
export const MAIL_SINK_URL = `http://127.0.0.1:${mailSinkPort}`;
/** HTTPS webhook receiver (self-signed; trusted by the API only). */
export const HOOK_URL = `https://localhost:${hookPort}`;

export const WEB_MODE = webMode();

/**
 * Docs site the web build links to (v6 CI-6). The default is the local
 * fumadocs dev server, which is also the web app's development fallback; a
 * production e2e build must be made with `NEXT_PUBLIC_DOCS_URL` set to this
 * value and `ALLOW_LOCAL_DOCS_URL=1`. The docs site is not started: specs
 * assert the links only.
 */
export const DOCS_URL = (
	process.env.E2E_DOCS_URL?.trim() || "http://localhost:4000"
).replace(TRAILING_SLASHES, "");
