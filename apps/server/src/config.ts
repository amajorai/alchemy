import { resolve } from "node:path";

import { parsePolarProducts } from "@alchemy/auth/lib/payments";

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
	repoRoot: string;
	sshKeys: string | null;
}

/** apps/server/src -> repo root. */
export const DEFAULT_REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");

const TRAILING_SLASHES = /\/+$/;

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
		repoRoot: resolve(blank(env.REPO_ROOT) ?? DEFAULT_REPO_ROOT),
		sshKeys: blank(env.GS_SSH_KEYS),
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
