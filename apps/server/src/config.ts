import { join, resolve } from "node:path";

import { parsePolarProducts } from "@alchemy/auth/lib/payments";
import {
	type CapacityResource,
	CapacityResourceSchema,
	HETZNER_LIMIT_ENV,
} from "@alchemy/shared/availability";
import {
	type BackupS3Config,
	parseBackupS3Config,
} from "@alchemy/shared/backups-offsite";
import {
	DEFAULT_PROVISIONER_GLOBAL_CONCURRENCY,
	parseAdminEmails,
} from "@alchemy/shared/fleet";
import { type LegalConfig, legalConfigFromEnv } from "@alchemy/shared/legal";
import {
	type LogDrainConfig,
	parseLogDrains,
} from "@alchemy/shared/observability";
import { type LocationId, LocationIdSchema } from "@alchemy/shared/plans";

import type { CoercedEnvSchema } from "./env";
import type { PlatformSecret } from "./lib/secret-box";

export type ProvisionerDriverName = "local" | "alchemy";
export type BillingMode = "subscription" | "usage" | "disabled";

export interface AppConfig {
	/** v4 F4: operators (ADMIN_EMAILS, lower-cased); empty = no /admin. */
	adminEmails: ReadonlySet<string>;
	/** v4 F4: bearer token of /internal/admin/v1/fleet/*; null = not mounted. */
	adminToken: string | null;
	/**
	 * v4 F4: build id of the current agent bundle (AGENT_BUILD_ID, else
	 * computed from the sources at boot); null when unknown (nothing is
	 * reported outdated).
	 */
	agentBuildId: string | null;
	/** AGENT_IP_BINDING (v3 H10): bind agent tokens to their VM's addresses. */
	agentIpBinding: boolean;
	aiModel: string;
	/** Alchemy state backend of the provisioner (v3 H12 readiness, H7 redaction). */
	alchemyState: { kind: string; url: string | null };
	/** SameSite of the Better Auth session cookies (v3 H14). */
	authCookieSameSite: "lax" | "none" | "strict";
	/** v4 F2: offsite backup bucket; null disables offsite backups. */
	backupS3: BackupS3Config | null;
	/** Legacy single platform secret (BETTER_AUTH_SECRET); see `platformSecrets`. */
	betterAuthSecret: string;
	betterAuthUrl: string;
	billingMode: BillingMode;
	/** Origins allowed for CORS, Better Auth trusted origins and browser WebSocket Origin checks. */
	corsOrigins: string[];
	/** v4 F6: CurseForge API key of the search proxy (never sent to agents). */
	curseforgeApiKey: string | null;
	databaseUrl: string;
	dnsZone: string | null;
	/**
	 * v5 e2e seams (H12), refused in production: a JSON mail sink, private
	 * notification hosts and the `/api/_test/*` routes.
	 */
	e2e: {
		allowPrivateHosts: boolean;
		mailSinkUrl: string | null;
		testRoutes: boolean;
	};
	/** Sender of invitation emails (with `resendApiKey`). */
	emailFrom: string | null;
	/**
	 * v5 B4: shared game Firewall ids (GS_GAME_FIREWALL_IDS, raw); null =
	 * looked up by label.
	 */
	gameFirewallIds: string | null;
	googleApiKey: string | null;
	hcloudToken: string | null;
	/** v5 B5: Hetzner account limits (HETZNER_LIMIT_*); absent = unknown. */
	hetznerLimits: Partial<Record<CapacityResource, number>>;
	/** v5 M3: see `provisionerMaxConcurrentJobs`. */
	hetznerRateLimitReserve: number;
	/** v7 L5: INFRA_HOST_KEYS=1, game stacks get GS_HOST_KEYS=1 (host-key pinning). */
	infraHostKeys: boolean;
	/** v5 B6: legal template placeholders (LEGAL_*). */
	legal: LegalConfig;
	/** v5: the local driver's data root (LOCAL_DATA_ROOT, default `<repoRoot>/.alchemy-local`). */
	localDataRoot: string;
	/**
	 * v6 OBS-1: log drains from LOG_DRAIN (validated at boot: production
	 * refuses unknown names and missing drain variables).
	 */
	logDrains: LogDrainConfig;
	maxServersPerUser: number;
	/** v6 OBS-2: bearer token of `/internal/metrics`; null = 404. */
	metricsToken: string | null;
	/** Native app schemes trusted by Better Auth (v3 H14, NATIVE_APP_ORIGINS). */
	nativeAppOrigins: string[];
	nodeEnv: "development" | "production" | "test";
	/** v6 OBS-3: Discord or Slack webhook for watchdog alerts; null = mail only. */
	opsAlertWebhookUrl: string | null;
	/**
	 * v5 B5: read token of the platform project; null when unset or equal
	 * to `hcloudToken` (one project, already counted).
	 */
	platformHcloudToken: string | null;
	/**
	 * v7 L3a: the platform secret keyring (BETTER_AUTH_SECRETS, current
	 * first, plus BETTER_AUTH_SECRET as version 0 when not listed). Unset =
	 * `[{ version: 0, value: BETTER_AUTH_SECRET }]`.
	 */
	platformSecrets: PlatformSecret[];
	polarAccessToken: string | null;
	polarProducts: Record<string, string>;
	polarServer: "sandbox" | "production";
	polarSuccessUrl: string;
	polarWebhookSecret: string | null;
	port: number;
	/** SIGTERM: wait this long for running provision jobs, then abort (v3 H12). */
	provisionerDrainMs: number;
	provisionerDriver: ProvisionerDriverName;
	/** v4 F4: provision jobs running at once across all API instances. */
	provisionerGlobalConcurrency: number;
	/**
	 * v5 M3: Hetzner API budget. `maxConcurrentJobs` per instance
	 * (PROVISIONER_MAX_CONCURRENT_JOBS); below `rateLimitReserve` remaining
	 * requests (HETZNER_RATE_LIMIT_RESERVE) only wakes are started.
	 */
	provisionerMaxConcurrentJobs: number;
	/** http(s) base URL agents dial. */
	publicApiUrl: string;
	/** Public base URL of the web app (invite links). */
	publicWebUrl: string;
	repoRoot: string;
	/** Resend API key for invitation emails; null = links are copied by hand. */
	resendApiKey: string | null;
	/**
	 * v7 L3a: the secret generated runtime fallbacks (RCON passwords) derive
	 * from: RUNTIME_SECRET_VERSION, else the oldest of `platformSecrets`, so
	 * a rotation does not change them.
	 */
	runtimeSecret: string;
	sshKeys: string | null;
	/**
	 * Platform-wide GS_STABLE_IP (process env passthrough): false disables
	 * Floating IPs (and with them the Static IP add-on) for every server.
	 */
	stableIp: boolean;
	/** v5 H8: support channels and status page shown in the catalog. */
	support: {
		discordUrl: string | null;
		email: string | null;
		statusPageUrl: string | null;
	};
	/** v4 F10: free trials offered (TRIAL_ENABLED not "0"). */
	trialEnabled: boolean;
	/** v4 F10/F12: Cloudflare Turnstile; null secret skips verification. */
	turnstile: { secretKey: string | null; siteKey: string | null };
	/**
	 * v6 OBS-3: locations with a deployed waker (WAKER_LOCATIONS, from the
	 * Platform stack); each must keep polling or the watchdog alerts.
	 */
	wakerLocations: string[];
	/** Operator override: Hetzner server id of the waker per location (F1). */
	wakerServerIds: Partial<Record<LocationId, string>>;
	/** Shared secret of the waker VMs; null disables the waker routes (503). */
	wakerToken: string | null;
	/** v7 L3b: the previous WAKER_TOKEN, accepted during a rotation; null = none. */
	wakerTokenPrevious: string | null;
}

const SECRET_ENTRY = /^(\d{1,9}):(.+)$/;
const MIN_PLATFORM_SECRET_CHARS = 32;

/**
 * v7 L3a: parse BETTER_AUTH_SECRETS (`"2:new,1:old"`, current first) into
 * the keyring; unset = BETTER_AUTH_SECRET alone as version 0. When set,
 * BETTER_AUTH_SECRET must be one of the listed values: the keyring is
 * exactly what is listed, so dropping an entry retires it everywhere
 * (SecretBox, Better Auth, runtime fallbacks).
 */
export function parsePlatformSecrets(
	raw: string | null | undefined,
	legacy: string
): PlatformSecret[] {
	const text = (raw ?? "").trim();
	if (text === "") {
		return [{ value: legacy, version: 0 }];
	}
	const ring: PlatformSecret[] = [];
	for (const entry of text.split(",")) {
		const match = SECRET_ENTRY.exec(entry.trim());
		if (!match) {
			throw new Error(
				'BETTER_AUTH_SECRETS entries must look like "<version>:<secret>" (comma-separated, current first)'
			);
		}
		const version = Number(match[1]);
		const value = (match[2] as string).trim();
		if (value.length < MIN_PLATFORM_SECRET_CHARS) {
			throw new Error(
				`BETTER_AUTH_SECRETS version ${version} must be at least ${MIN_PLATFORM_SECRET_CHARS} characters`
			);
		}
		if (ring.some((secret) => secret.version === version)) {
			throw new Error(`BETTER_AUTH_SECRETS lists version ${version} twice`);
		}
		ring.push({ value, version });
	}
	// v7 review: never keep BETTER_AUTH_SECRET implicitly. It is Better
	// Auth's legacy key and would otherwise stay in the keyring (and derive
	// the runtime fallbacks) after the operator dropped it, e.g. after a leak.
	if (!ring.some((secret) => secret.value === legacy)) {
		throw new Error(
			"BETTER_AUTH_SECRET must equal one BETTER_AUTH_SECRETS entry (list the old secret as 0:<old> while rotating; after dropping it, set BETTER_AUTH_SECRET to the current secret)"
		);
	}
	return ring;
}

/**
 * v7 L3a: the secret of generated runtime fallbacks: `version` when given
 * (must be configured), else the oldest (lowest version) of the keyring.
 */
export function runtimeSecretFor(
	ring: readonly PlatformSecret[],
	version: number | null | undefined
): string {
	if (version !== null && version !== undefined) {
		const pinned = ring.find((secret) => secret.version === version);
		if (!pinned) {
			throw new Error(
				`RUNTIME_SECRET_VERSION=${version} is not a configured platform secret version`
			);
		}
		return pinned.value;
	}
	const [oldest] = [...ring].sort((a, b) => a.version - b.version);
	if (!oldest) {
		throw new Error("No platform secret configured");
	}
	return oldest.value;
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

/** A second project's token, or null when it is the same project's. */
const separateToken = (
	token: string | null,
	primary: string | null
): string | null => (token && token !== primary ? token : null);

/** Default of PROVISIONER_DRAIN_MS: 20 minutes (v3 H12). */
export const DEFAULT_PROVISIONER_DRAIN_MS = 20 * 60_000;
/** Default of NATIVE_APP_ORIGINS: the native app's scheme. */
export const DEFAULT_NATIVE_APP_ORIGINS = ["alchemy://"];

function splitList(value: string | undefined | null): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

/** v5 M3: provision jobs one API instance runs at once (default). */
export const DEFAULT_MAX_CONCURRENT_JOBS = 4;
/** v5 M3: Hetzner requests kept for wakes (of 3600 per hour). */
export const DEFAULT_HETZNER_RATE_LIMIT_RESERVE = 300;

/** `HETZNER_LIMIT_*` as numbers (unset / invalid = unknown). */
export function parseHetznerLimits(
	env: Record<string, unknown>
): Partial<Record<CapacityResource, number>> {
	const limits: Partial<Record<CapacityResource, number>> = {};
	for (const resource of CapacityResourceSchema.options) {
		const raw = env[HETZNER_LIMIT_ENV[resource]];
		const value = typeof raw === "number" ? raw : Number(raw);
		if (
			raw !== undefined &&
			raw !== "" &&
			Number.isInteger(value) &&
			value > 0
		) {
			limits[resource] = value;
		}
	}
	return limits;
}

const truthy = (value: string | undefined | null): boolean =>
	["1", "true", "yes"].includes((value ?? "").trim().toLowerCase());

/** v5 e2e seams; any of them set in production fails the boot. */
export function parseE2eConfig(
	env: Pick<
		CoercedEnvSchema,
		| "E2E_MAIL_SINK_URL"
		| "E2E_TEST_ROUTES"
		| "NODE_ENV"
		| "NOTIFY_ALLOW_PRIVATE_HOSTS"
	>
): AppConfig["e2e"] {
	const e2e = {
		allowPrivateHosts: truthy(env.NOTIFY_ALLOW_PRIVATE_HOSTS),
		mailSinkUrl: blank(env.E2E_MAIL_SINK_URL),
		testRoutes: truthy(env.E2E_TEST_ROUTES),
	};
	if (
		env.NODE_ENV === "production" &&
		(e2e.allowPrivateHosts || e2e.mailSinkUrl || e2e.testRoutes)
	) {
		throw new Error(
			"E2E_MAIL_SINK_URL, NOTIFY_ALLOW_PRIVATE_HOSTS and E2E_TEST_ROUTES are test seams and refused when NODE_ENV=production"
		);
	}
	return e2e;
}

/**
 * v6 OBS-1: parse LOG_DRAIN. In production an unknown drain or a missing
 * drain variable fails the boot; elsewhere `warn` is told and the bad
 * entries are dropped.
 */
export function logDrainConfig(
	env: Record<string, string | undefined>,
	nodeEnv: AppConfig["nodeEnv"],
	warn: (message: string) => void = () => undefined
): LogDrainConfig {
	const parsed = parseLogDrains(env);
	const problems = [
		...parsed.unknown.map((name) => `unknown drain "${name}"`),
		...parsed.missing.map(({ env: name, kind }) => `${kind} needs ${name}`),
	];
	if (problems.length === 0) {
		return parsed;
	}
	const message = `LOG_DRAIN: ${problems.join("; ")}`;
	if (nodeEnv === "production") {
		throw new Error(message);
	}
	warn(message);
	const missingKinds = new Set(parsed.missing.map(({ kind }) => kind));
	return {
		kinds: parsed.kinds.filter((kind) => !missingKinds.has(kind)),
		missing: parsed.missing,
		unknown: parsed.unknown,
	};
}

/** Build the typed application config from the varlock-validated env. */
export function loadConfig(env: CoercedEnvSchema): AppConfig {
	const repoRoot = resolve(blank(env.REPO_ROOT) ?? DEFAULT_REPO_ROOT);
	const extraOrigins = splitList(env.CORS_EXTRA_ORIGINS);
	const nativeAppOrigins = splitList(env.NATIVE_APP_ORIGINS);
	const platformSecrets = parsePlatformSecrets(
		env.BETTER_AUTH_SECRETS,
		env.BETTER_AUTH_SECRET
	);
	const config: AppConfig = {
		adminEmails: parseAdminEmails(env.ADMIN_EMAILS),
		adminToken: blank(env.ADMIN_TOKEN),
		agentBuildId: blank(env.AGENT_BUILD_ID),
		agentIpBinding: env.AGENT_IP_BINDING === true,
		aiModel: blank(env.AI_MODEL) ?? "gemini-2.5-flash",
		alchemyState: {
			kind: (blank(env.ALCHEMY_STATE) ?? "local").toLowerCase(),
			url: blank(env.ALCHEMY_STATE_URL),
		},
		authCookieSameSite: env.AUTH_COOKIE_SAME_SITE ?? "lax",
		backupS3: parseBackupS3Config({
			BACKUP_S3_ACCESS_KEY_ID: env.BACKUP_S3_ACCESS_KEY_ID,
			BACKUP_S3_BUCKET: env.BACKUP_S3_BUCKET,
			BACKUP_S3_ENDPOINT: env.BACKUP_S3_ENDPOINT,
			BACKUP_S3_FORCE_PATH_STYLE: (blank(env.BACKUP_S3_FORCE_PATH_STYLE) ??
				undefined) as "0" | "1" | undefined,
			BACKUP_S3_PREFIX: env.BACKUP_S3_PREFIX,
			BACKUP_S3_REGION: env.BACKUP_S3_REGION,
			BACKUP_S3_SECRET_ACCESS_KEY: env.BACKUP_S3_SECRET_ACCESS_KEY,
		}),
		betterAuthSecret: env.BETTER_AUTH_SECRET,
		betterAuthUrl: env.BETTER_AUTH_URL,
		billingMode: env.BILLING_MODE,
		corsOrigins: [env.CORS_ORIGIN, ...extraOrigins],
		curseforgeApiKey: blank(env.CF_API_KEY),
		databaseUrl: env.DATABASE_URL,
		dnsZone: blank(env.GS_DNS_ZONE),
		e2e: parseE2eConfig(env),
		emailFrom: blank(env.EMAIL_FROM),
		gameFirewallIds: blank(env.GS_GAME_FIREWALL_IDS),
		googleApiKey: blank(env.GOOGLE_GENERATIVE_AI_API_KEY),
		hcloudToken: blank(env.HCLOUD_TOKEN),
		hetznerLimits: parseHetznerLimits(
			env as unknown as Record<string, unknown>
		),
		hetznerRateLimitReserve:
			env.HETZNER_RATE_LIMIT_RESERVE ?? DEFAULT_HETZNER_RATE_LIMIT_RESERVE,
		infraHostKeys: truthy(String(env.INFRA_HOST_KEYS)),
		legal: legalConfigFromEnv(
			env as unknown as Record<string, string | undefined>
		),
		localDataRoot: resolve(
			blank(env.LOCAL_DATA_ROOT) ?? join(repoRoot, ".alchemy-local")
		),
		logDrains: logDrainConfig(
			env as unknown as Record<string, string | undefined>,
			env.NODE_ENV,
			(message) => process.stderr.write(`[config] ${message}\n`)
		),
		maxServersPerUser: env.MAX_SERVERS_PER_USER,
		metricsToken: blank(env.METRICS_TOKEN),
		nativeAppOrigins:
			nativeAppOrigins.length > 0
				? nativeAppOrigins
				: DEFAULT_NATIVE_APP_ORIGINS,
		nodeEnv: env.NODE_ENV,
		opsAlertWebhookUrl: blank(env.OPS_ALERT_WEBHOOK_URL),
		platformHcloudToken: separateToken(
			blank(env.PLATFORM_HCLOUD_TOKEN),
			blank(env.HCLOUD_TOKEN)
		),
		platformSecrets,
		polarAccessToken: blank(env.POLAR_ACCESS_TOKEN),
		polarProducts: parsePolarProducts(env.POLAR_PRODUCTS),
		polarServer: env.POLAR_SERVER,
		polarSuccessUrl: env.POLAR_SUCCESS_URL,
		polarWebhookSecret: blank(env.POLAR_WEBHOOK_SECRET),
		port: env.PORT ?? 3000,
		provisionerDrainMs:
			env.PROVISIONER_DRAIN_MS ?? DEFAULT_PROVISIONER_DRAIN_MS,
		provisionerDriver: env.PROVISIONER_DRIVER,
		provisionerGlobalConcurrency:
			env.PROVISIONER_GLOBAL_CONCURRENCY ??
			DEFAULT_PROVISIONER_GLOBAL_CONCURRENCY,
		provisionerMaxConcurrentJobs:
			env.PROVISIONER_MAX_CONCURRENT_JOBS ?? DEFAULT_MAX_CONCURRENT_JOBS,
		publicApiUrl: (blank(env.PUBLIC_API_URL) ?? env.BETTER_AUTH_URL).replace(
			TRAILING_SLASHES,
			""
		),
		publicWebUrl: (blank(env.PUBLIC_WEB_URL) ?? env.CORS_ORIGIN).replace(
			TRAILING_SLASHES,
			""
		),
		repoRoot,
		resendApiKey: blank(env.RESEND_API_KEY),
		runtimeSecret: runtimeSecretFor(
			platformSecrets,
			env.RUNTIME_SECRET_VERSION
		),
		sshKeys: blank(env.GS_SSH_KEYS),
		stableIp: (process.env.GS_STABLE_IP ?? "").trim() !== "false",
		support: {
			discordUrl: blank(env.SUPPORT_DISCORD_URL),
			email: blank(env.SUPPORT_EMAIL),
			statusPageUrl: blank(env.STATUS_PAGE_URL),
		},
		trialEnabled: String(env.TRIAL_ENABLED ?? "1").trim() !== "0",
		turnstile: {
			secretKey: blank(env.TURNSTILE_SECRET_KEY),
			siteKey: blank(env.TURNSTILE_SITE_KEY),
		},
		wakerLocations: splitList(env.WAKER_LOCATIONS),
		wakerServerIds: parseWakerServerIds(env.WAKER_SERVER_IDS),
		wakerToken: blank(env.WAKER_TOKEN),
		wakerTokenPrevious: blank(env.WAKER_TOKEN_PREVIOUS),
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
