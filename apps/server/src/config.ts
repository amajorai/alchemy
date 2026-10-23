import { resolve } from "node:path";

import { parsePolarProducts } from "@alchemy/auth/lib/payments";
import { type LocationId, LocationIdSchema } from "@alchemy/shared/plans";

import type { CoercedEnvSchema } from "./env";

export type ProvisionerDriverName = "local" | "alchemy";
export type BillingMode = "subscription" | "usage" | "disabled";

export interface AppConfig {
	aiModel: string;
	betterAuthSecret: string;
	betterAuthUrl: string;
	billingMode: BillingMode;
	/** Origins allowed for CORS, Better Auth trusted origins and browser WebSocket Origin checks. */
	corsOrigins: string[];
	databaseUrl: string;
	dnsZone: string | null;
	/** Sender of invitation emails (with `resendApiKey`). */
	emailFrom: string | null;
	googleApiKey: string | null;
	hcloudToken: string | null;
	maxServersPerUser: number;
	nodeEnv: "development" | "production" | "test";
	polarAccessToken: string | null;
	polarProducts: Record<string, string>;
	polarServer: "sandbox" | "production";
	polarSuccessUrl: string;
	polarWebhookSecret: string | null;
	port: number;
	provisionerDriver: ProvisionerDriverName;
	/** http(s) base URL agents dial. */
	publicApiUrl: string;
	/** Public base URL of the web app (invite links). */
	publicWebUrl: string;
	repoRoot: string;
	/** Resend API key for invitation emails; null = links are copied by hand. */
	resendApiKey: string | null;
	sshKeys: string | null;
	/** Operator override: Hetzner server id of the waker per location (F1). */
	wakerServerIds: Partial<Record<LocationId, string>>;
	/** Shared secret of the waker VMs; null disables the waker routes (503). */
	wakerToken: string | null;
}

/** apps/server/src -> repo root. */
export const DEFAULT_REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");

const TRAILING_SLASHES = /\/+$/;
const NUMERIC_ID = /^[1-9]\d{0,11}$/;

/** Parse `WAKER_SERVER_IDS` (JSON `{ "<location>": "<hetzner id>" }`). */
export function parseWakerServerIds(
	value: string | null | undefined
): Partial<Record<LocationId, string>> {
	if (!value || value.trim() === "") {
		return {};
	}
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("WAKER_SERVER_IDS must be a JSON object { location: id }");
	}
	const out: Partial<Record<LocationId, string>> = {};
	for (const [location, id] of Object.entries(parsed)) {
		const loc = LocationIdSchema.safeParse(location);
		const text = typeof id === "number" ? String(id) : id;
		if (!(loc.success && typeof text === "string" && NUMERIC_ID.test(text))) {
			throw new Error(
				`WAKER_SERVER_IDS["${location}"] must be a numeric Hetzner server id for a known location`
			);
		}
		out[loc.data] = text;
	}
	return out;
}

const blank = (value: string | undefined | null): string | null =>
	value && value.trim() !== "" ? value.trim() : null;

/** Build the typed application config from the varlock-validated env. */
export function loadConfig(env: CoercedEnvSchema): AppConfig {
	const extraOrigins = (env.CORS_EXTRA_ORIGINS ?? "")
		.split(",")
		.map((o) => o.trim())
		.filter(Boolean);
	const config: AppConfig = {
		aiModel: blank(env.AI_MODEL) ?? "gemini-2.5-flash",
		betterAuthSecret: env.BETTER_AUTH_SECRET,
		betterAuthUrl: env.BETTER_AUTH_URL,
		billingMode: env.BILLING_MODE,
		corsOrigins: [env.CORS_ORIGIN, ...extraOrigins],
		databaseUrl: env.DATABASE_URL,
		dnsZone: blank(env.GS_DNS_ZONE),
		emailFrom: blank(env.EMAIL_FROM),
		googleApiKey: blank(env.GOOGLE_GENERATIVE_AI_API_KEY),
		hcloudToken: blank(env.HCLOUD_TOKEN),
		maxServersPerUser: env.MAX_SERVERS_PER_USER,
		nodeEnv: env.NODE_ENV,
		polarAccessToken: blank(env.POLAR_ACCESS_TOKEN),
		polarProducts: parsePolarProducts(env.POLAR_PRODUCTS),
		polarServer: env.POLAR_SERVER,
		polarSuccessUrl: env.POLAR_SUCCESS_URL,
		polarWebhookSecret: blank(env.POLAR_WEBHOOK_SECRET),
		port: env.PORT ?? 3000,
		provisionerDriver: env.PROVISIONER_DRIVER,
		publicApiUrl: (blank(env.PUBLIC_API_URL) ?? env.BETTER_AUTH_URL).replace(
			TRAILING_SLASHES,
			""
		),
		publicWebUrl: (blank(env.PUBLIC_WEB_URL) ?? env.CORS_ORIGIN).replace(
			TRAILING_SLASHES,
			""
		),
		repoRoot: resolve(blank(env.REPO_ROOT) ?? DEFAULT_REPO_ROOT),
		resendApiKey: blank(env.RESEND_API_KEY),
		sshKeys: blank(env.GS_SSH_KEYS),
		wakerServerIds: parseWakerServerIds(env.WAKER_SERVER_IDS),
		wakerToken: blank(env.WAKER_TOKEN),
	};
	if (config.provisionerDriver === "alchemy" && !config.hcloudToken) {
		throw new Error(
			'HCLOUD_TOKEN is required when PROVISIONER_DRIVER="alchemy"'
		);
	}
	if (config.billingMode !== "disabled" && !config.polarAccessToken) {
		throw new Error(
			`POLAR_ACCESS_TOKEN is required when BILLING_MODE="${config.billingMode}"`
		);
	}
	return config;
}
