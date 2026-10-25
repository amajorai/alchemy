/**
 * "Platform" control-plane stack (entrypoint: root `alchemy.run.ts`).
 *
 *   Hetzner.Server "control"  (cpx32, Ubuntu 24.04; cloud-init: git, Bun, Caddy)
 *   Hetzner.Firewall          (80/443 tcp, 443 udp, ICMP, 22 tcp)
 *   Hetzner.Volume "state"    (/mnt/platform: repo checkout + `.alchemy/` state of every game server)
 *   Hetzner.Website.Nextjs    (apps/web, unit on :3000)
 *   PlatformSupervisor        (unit: git checkout + `bun install` + API on :3001 + Caddyfile)
 *   DocsSite "Docs"           (apps/fumadocs, unit on :4000; only with PLATFORM_DOCS_HOST, v5 B8)
 *   RecordSets app/api/docs   (only when PLATFORM_DNS_ZONE is set)
 *   Wakers (wake-on-connect, ./wakers.ts) only while the customer VMs share
 *   the platform's project: a Floating IP can only be assigned to a server
 *   of its own project, so with a separate customer project
 *   (PROVISIONER_HCLOUD_TOKEN) the CustomerBase stack declares them.
 *
 * All inputs come from process.env at deploy time — see README.md.
 */
import { parseBackupS3Config } from "@alchemy/shared/backups-offsite";
import {
	LOG_DRAIN_ENV,
	LOG_DRAIN_OPTIONAL_ENV,
	LOG_DRAIN_REQUIRED_ENV,
	METRICS_TOKEN_ENV,
	parseLogDrains,
} from "@alchemy/shared/observability";
import type { LocationId, NetworkZone } from "@alchemy/shared/plans";
import {
	LAUNCH_WAKER_NETWORK_ZONES,
	LOCATION_LIST,
	networkZoneOf,
} from "@alchemy/shared/plans";
import { WAKER_TOKEN_PREVIOUS_ENV } from "@alchemy/shared/waker";
import { RemovalPolicy, Stack } from "alchemy";
import {
	Firewall,
	providers,
	RecordSet,
	Server,
	SshKey,
	Volume,
	Website,
} from "alchemy/Hetzner";
import type { Output } from "alchemy/Output";
import { map as mapOutput } from "alchemy/Output";
import { RandomProvider } from "alchemy/Random";
import { Effect, Layer } from "effect";

import { controlPlaneUserData } from "./cloud-init";
import { lookupZone, normalizeDomain } from "./dns";
import { DOCS_PORT, DocsSite } from "./docs-site";
import type { HostKey } from "./host-keys";
import {
	declareHostKeySeed,
	firstBootUserData,
	hostKeyFor,
	hostKeyOutputs,
	hostKeysEnabled,
	hostPublicKeyOf,
} from "./host-keys";
import type { BackupConfig } from "./platform-backup";
import { readBackupInputs } from "./platform-backup";
import {
	PLATFORM_BUNDLE_CACHE_DIR,
	PLATFORM_CURRENT_DIR,
} from "./platform-paths";
import PlatformSupervisor, {
	API_PORT,
	DEFAULT_PROVISIONER_DRAIN_MS,
	PlatformDeployment,
	supervisorStopTimeoutSec,
} from "./platform-supervisor";
import { stateLayer } from "./state";
import type { WakerInputs } from "./wakers";
import {
	configuredWakerTypeLocations,
	deployWaker,
	planWakerNodes,
	platformOwnsWakers,
	readWakerInputs,
} from "./wakers";

export const PLATFORM_STACK_NAME = "Platform";

const LIST_SEPARATOR = /[,\n]/;
const ANYWHERE = ["0.0.0.0/0", "::/0"];

/** v6 OBS-2/3: locations that must have a polling waker (comma list). */
export const WAKER_LOCATIONS_ENV = "WAKER_LOCATIONS";

/**
 * v6 OBS-1/2/3: the drain selector and every evlog drain variable
 * (`@alchemy/shared/observability`), the `/internal/metrics` bearer and the
 * operator alert webhook. Each is optional; unset = that feature is off.
 */
export const OBSERVABILITY_PASSTHROUGH: readonly string[] = [
	...new Set([
		LOG_DRAIN_ENV.drain,
		...Object.values(LOG_DRAIN_REQUIRED_ENV).flat(),
		...Object.values(LOG_DRAIN_OPTIONAL_ENV).flat(),
		METRICS_TOKEN_ENV,
		LOG_DRAIN_ENV.opsAlertWebhook,
	]),
];

/** Variables copied verbatim from the deploy environment into the API env. */
const API_PASSTHROUGH = [
	"DATABASE_URL",
	// Platform-project token: the API's capacity gauge adds this project's
	// usage to the customer project's (Hetzner limits are per account).
	"PLATFORM_HCLOUD_TOKEN",
	"BETTER_AUTH_SECRET",
	"GOOGLE_GENERATIVE_AI_API_KEY",
	"ALCHEMY_STATE",
	"ALCHEMY_STATE_URL",
	// Shared secret of the internal waker API (also written to every waker).
	"WAKER_TOKEN",
	// v7 L3b: the previous master token, accepted while WAKER_TOKEN rotates.
	WAKER_TOKEN_PREVIOUS_ENV,
	// v7 L3a: which BETTER_AUTH_SECRETS version derives runtime fallbacks
	// (BETTER_AUTH_SECRETS itself travels with the BETTER_AUTH_ prefix).
	"RUNTIME_SECRET_VERSION",
	// v3 H13: Mongo has its own point-in-time backups (no mongodump timer).
	"MONGO_HAS_PITR",
	// v4: optional third-party services and operator knobs. Each one is off
	// (its feature hidden) when unset; see packages/infra/README.md.
	"CF_API_KEY",
	"TURNSTILE_SECRET_KEY",
	// The API reads TURNSTILE_SITE_KEY; when only the web's
	// NEXT_PUBLIC_TURNSTILE_SITE_KEY is set, collectApiEnv copies it over.
	"TURNSTILE_SITE_KEY",
	"NEXT_PUBLIC_TURNSTILE_SITE_KEY",
	"ADMIN_EMAILS",
	"ADMIN_TOKEN",
	"TRIAL_ENABLED",
	"AGENT_BUILD_ID",
	// v5 B8: sign-up verification emails (without a key they only reach the log).
	"RESEND_API_KEY",
	"EMAIL_FROM",
	// v5 H8 / M16: support channels and the status page in catalog features.
	"SUPPORT_EMAIL",
	"SUPPORT_DISCORD_URL",
	"STATUS_PAGE_URL",
	// v4/v5 operator knobs the API reads (each optional).
	"MAX_SERVERS_PER_USER",
	"CORS_EXTRA_ORIGINS",
	"NATIVE_APP_ORIGINS",
	"AUTH_COOKIE_SAME_SITE",
	"AGENT_IP_BINDING",
	"WAKER_SERVER_IDS",
	// v6 OBS-1/2/3: log drains + error tracking, the metrics bearer and the
	// watchdog's webhook. WAKER_LOCATIONS is derived from the deployed wakers
	// ({@link wakerLocationsEnv}); an explicit value wins.
	...OBSERVABILITY_PASSTHROUGH,
	WAKER_LOCATIONS_ENV,
];
/**
 * Variables the web app is built with when set (Next.js inlines
 * `NEXT_PUBLIC_*` at build time). Unset ones are left out, so the web env
 * (and the build) of an existing deploy does not change.
 */
export const WEB_PASSTHROUGH = [
	"NEXT_PUBLIC_TURNSTILE_SITE_KEY",
	// v5 B8/H9: absolute site URL (metadataBase) and the docs site; the docs
	// URL defaults to https://<PLATFORM_DOCS_HOST> when the docs are deployed.
	"NEXT_PUBLIC_SITE_URL",
	"NEXT_PUBLIC_DOCS_URL",
	// v5 B6: the web renders the legal templates on the server.
	"LEGAL_COMPANY_NAME",
	"LEGAL_JURISDICTION",
	"LEGAL_CONTACT_EMAIL",
	"LEGAL_EFFECTIVE_DATE",
	// v6 OPS-2: security.txt Contact (falls back to SUPPORT_EMAIL, then the API catalog).
	"SECURITY_CONTACT_EMAIL",
	"SUPPORT_EMAIL",
] as const;
/** Variables the docs site is built with when set. */
export const DOCS_PASSTHROUGH = [
	"NEXT_PUBLIC_DOCS_GITHUB_REPO",
	"NEXT_PUBLIC_DOCS_GITHUB_BRANCH",
] as const;
/** Prefixes copied from the deploy environment into the API env. */
const API_PASSTHROUGH_PREFIXES = [
	"POLAR_",
	"BETTER_AUTH_",
	"BILLING_",
	"PROVISIONER_",
	"GS_",
	"AI_",
	"EVLOG_",
	// v4 F2: offsite game backups (the operator creates the bucket).
	"BACKUP_S3_",
	// v5 B6: legal template placeholders (`LEGAL_ENV` in @alchemy/shared/legal).
	"LEGAL_",
	// v5 B5: Hetzner account limits of the capacity gauge (`HETZNER_LIMIT_ENV`).
	"HETZNER_LIMIT_",
];
/**
 * e2e/test seams (v5 H12) that must never reach a production API, whether
 * passed through or set with `PLATFORM_API_ENV_*`: the plan fails instead.
 */
const FORBIDDEN_API_ENV = [/^E2E_/, /^NOTIFY_ALLOW_PRIVATE_HOSTS$/];
/** `PLATFORM_API_ENV_<NAME>=value` -> `<NAME>=value` in the API env. */
const API_ENV_PREFIX = "PLATFORM_API_ENV_";

const splitList = (value: string | undefined): string[] =>
	(value ?? "")
		.split(LIST_SEPARATOR)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);

const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
	const value = env[name]?.trim();
	if (!value) {
		throw new Error(`Platform stack: ${name} is required`);
	}
	return value;
};

export interface PlatformInputs {
	readonly acmeEmail: string | undefined;
	/** API env without the values that depend on resources (see below). */
	readonly apiEnv: Record<string, string>;
	readonly apiHost: string;
	readonly appHost: string;
	/** Platform backups (`PLATFORM_BACKUP_S3_*`, v3 H13); null = off. */
	readonly backup: BackupConfig | null;
	readonly destroyState: boolean;
	readonly dnsZone: string | undefined;
	readonly dnsZoneId: string | undefined;
	/** v5 B8: env of the docs unit; null when the docs site is not deployed. */
	readonly docsEnv: Record<string, string> | null;
	/** v5 B8: `PLATFORM_DOCS_HOST` (docs.<domain>); undefined = no docs site. */
	readonly docsHost: string | undefined;
	readonly domain: string;
	readonly gitToken: string | undefined;
	/**
	 * v7 L5 (`INFRA_HOST_KEYS=1`): the control VM and the wakers get pinned
	 * SSH host keys. Turning it on (or off) replaces those VMs.
	 */
	readonly hostKeys: boolean;
	readonly location: string;
	readonly release: string;
	readonly repoRef: string;
	readonly repoUrl: string;
	readonly serverType: string;
	readonly sshAllowedCidrs: string[];
	readonly sshKeys: string[];
	readonly stateVolumeGb: number;
	/** `TimeoutStopSec` of the supervisor: `PROVISIONER_DRAIN_MS` + 60 s (v3 H12). */
	readonly stopTimeoutSec: number;
	readonly wakers: WakerInputs;
	/**
	 * Whether this stack declares the wakers ({@link platformOwnsWakers});
	 * false = CustomerBase owns them (separate customer project).
	 */
	readonly wakersHere: boolean;
	/** v5 H5: locations whose waker type is set explicitly (an existing waker otherwise keeps its type). */
	readonly wakerTypeConfigured: LocationId[];
	/** Operator warnings printed at plan time. */
	readonly warnings: string[];
	/** Env of the web unit (see {@link collectWebEnv}). */
	readonly webEnv: Record<string, string>;
}

const optional = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
	env[name]?.trim() || undefined;

const isApiPassthrough = (key: string): boolean =>
	key !== "PROVISIONER_HCLOUD_TOKEN" &&
	(API_PASSTHROUGH.includes(key) ||
		API_PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix)));

/**
 * The API reports its Turnstile site key (`TURNSTILE_SITE_KEY`) to the web
 * app, which only renders the widget when one is reported. Operators set the
 * web's `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, so it is the fallback; without any
 * site key the API would enforce verification behind a hidden widget.
 */
const turnstileSiteKeyEnv = (
	env: Readonly<Partial<Record<string, string>>>
): Record<string, string> => {
	if (env.TURNSTILE_SITE_KEY?.trim()) {
		return {};
	}
	const siteKey = env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim();
	return siteKey ? { TURNSTILE_SITE_KEY: siteKey } : {};
};

/**
 * Environment of the API server process: computed defaults, then
 * pass-through variables from the deploy environment, then explicit
 * `PLATFORM_API_ENV_*` overrides, then values the platform must control.
 */
export const collectApiEnv = (
	env: NodeJS.ProcessEnv,
	hosts: { apiHost: string; appHost: string }
): Record<string, string> => {
	const passthrough: Record<string, string> = {};
	const overrides: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined || value === "") {
			continue;
		}
		if (key.startsWith(API_ENV_PREFIX)) {
			overrides[key.slice(API_ENV_PREFIX.length)] = value;
		} else if (isApiPassthrough(key)) {
			passthrough[key] = value;
		}
	}
	const apiUrl = `https://${hosts.apiHost}`;
	const appUrl = `https://${hosts.appHost}`;
	const apiEnv: Record<string, string> = {
		// Agent/waker bundles shared by every provisioner job (v3 F4).
		ALCHEMY_BUNDLE_CACHE: PLATFORM_BUNDLE_CACHE_DIR,
		BETTER_AUTH_URL: apiUrl,
		CONTROL_PLANE_URL: apiUrl,
		CORS_ORIGIN: appUrl,
		POLAR_SUCCESS_URL: `${appUrl}/dashboard?checkout_id={CHECKOUT_ID}`,
		PROVISIONER_DRIVER: "alchemy",
		PUBLIC_API_URL: apiUrl,
		PUBLIC_WEB_URL: appUrl,
		...passthrough,
		...overrides,
		...turnstileSiteKeyEnv({ ...passthrough, ...overrides }),
		// The supervisor replaces it with the concrete release directory.
		ALCHEMY_REPO_ROOT: PLATFORM_CURRENT_DIR,
		HCLOUD_TOKEN:
			optional(env, "PROVISIONER_HCLOUD_TOKEN") ??
			requireEnv(env, "HCLOUD_TOKEN"),
		NODE_ENV: "production",
		PORT: String(API_PORT),
	};
	requireEnv(apiEnv, "DATABASE_URL");
	requireEnv(apiEnv, "BETTER_AUTH_SECRET");
	const forbidden = Object.keys(overrides).filter((key) =>
		FORBIDDEN_API_ENV.some((pattern) => pattern.test(key))
	);
	if (forbidden.length > 0) {
		throw new Error(
			`Platform stack: ${forbidden.join(", ")} are test-only seams and must not be set on the production API`
		);
	}
	// v4 F2: a partial or malformed BACKUP_S3_* set would crash the API at
	// boot; fail the deploy at plan time instead.
	try {
		parseBackupS3Config(apiEnv);
	} catch (error) {
		throw new Error(
			`Platform stack: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error }
		);
	}
	// v6 OBS-1: the production API refuses to boot with an unknown drain or
	// a drain whose required variables are missing; fail the plan instead.
	const drains = parseLogDrains(apiEnv);
	const drainErrors = [
		...drains.unknown.map(
			(name) =>
				`${LOG_DRAIN_ENV.drain}: unknown drain "${name}" (expected ${Object.keys(LOG_DRAIN_REQUIRED_ENV).join(", ")})`
		),
		...drains.missing.map(
			(entry) =>
				`${LOG_DRAIN_ENV.drain}: the ${entry.kind} drain needs ${entry.env}`
		),
	];
	if (drainErrors.length > 0) {
		throw new Error(`Platform stack: ${drainErrors.join("; ")}`);
	}
	return apiEnv;
};

/**
 * v6 OBS-2/3: `WAKER_LOCATIONS` of the API, the comma list of the locations
 * that run a waker (whichever stack deploys them), so the watchdog alerts
 * when one of them stops polling. An explicit value (passthrough or
 * `PLATFORM_API_ENV_WAKER_LOCATIONS`) wins; no wakers = unset.
 */
export const wakerLocationsEnv = (
	apiEnv: Readonly<Record<string, string | undefined>>,
	wakers: WakerInputs
): Record<string, string> => {
	if (apiEnv[WAKER_LOCATIONS_ENV]?.trim() || wakers.nodes.length === 0) {
		return {};
	}
	return {
		[WAKER_LOCATIONS_ENV]: wakers.nodes.map((node) => node.location).join(","),
	};
};

/** Minimum length of `METRICS_TOKEN` before the plan warns. */
const MIN_METRICS_TOKEN_LENGTH = 32;

/**
 * v6 plan-time warnings about observability: no log drain (logs only in
 * the control VM's journal), no metrics token, nobody to receive watchdog
 * alerts, or a short metrics bearer.
 */
export const observabilityWarnings = (
	apiEnv: Readonly<Record<string, string | undefined>>
): string[] => {
	const warnings: string[] = [];
	if (!apiEnv[LOG_DRAIN_ENV.drain]?.trim()) {
		warnings.push(
			`${LOG_DRAIN_ENV.drain} is not set: production logs stay in the control VM's journal and errors are not tracked. Set ${LOG_DRAIN_ENV.drain} (otlp, axiom and/or sentry) with the drain's variables.`
		);
	}
	const metricsToken = apiEnv[METRICS_TOKEN_ENV]?.trim();
	if (!metricsToken) {
		warnings.push(
			`${METRICS_TOKEN_ENV} is not set: /internal/metrics answers 404 and nothing can scrape the platform metrics.`
		);
	} else if (metricsToken.length < MIN_METRICS_TOKEN_LENGTH) {
		warnings.push(
			`${METRICS_TOKEN_ENV} is shorter than ${MIN_METRICS_TOKEN_LENGTH} characters: use a long random bearer (openssl rand -hex 32).`
		);
	}
	if (
		!(
			apiEnv[LOG_DRAIN_ENV.opsAlertWebhook]?.trim() ||
			apiEnv.ADMIN_EMAILS?.trim()
		)
	) {
		warnings.push(
			`Neither ${LOG_DRAIN_ENV.opsAlertWebhook} nor ADMIN_EMAILS is set: platform watchdog alerts (stale wakers, backlogs, state backups) reach nobody.`
		);
	}
	return warnings;
};

/**
 * Environment of the Next.js web unit. With a docs host (v5 B8) the web's
 * Docs links point at it unless NEXT_PUBLIC_DOCS_URL is set explicitly.
 */
export const collectWebEnv = (
	env: NodeJS.ProcessEnv,
	hosts: { apiHost: string; docsHost?: string | undefined }
): Record<string, string> => {
	const webEnv: Record<string, string> = {
		NEXT_PUBLIC_SERVER_URL: `https://${hosts.apiHost}`,
		NODE_ENV: "production",
	};
	if (hosts.docsHost) {
		webEnv.NEXT_PUBLIC_DOCS_URL = `https://${hosts.docsHost}`;
	}
	for (const key of WEB_PASSTHROUGH) {
		const value = optional(env, key);
		if (value) {
			webEnv[key] = value;
		}
	}
	return webEnv;
};

/** Environment of the docs unit (v5 B8): its own public URL plus the docs knobs. */
export const collectDocsEnv = (
	env: NodeJS.ProcessEnv,
	hosts: { docsHost: string }
): Record<string, string> => {
	const docsEnv: Record<string, string> = {
		NEXT_PUBLIC_DOCS_URL: `https://${hosts.docsHost}`,
		NODE_ENV: "production",
	};
	for (const key of DOCS_PASSTHROUGH) {
		const value = optional(env, key);
		if (value) {
			docsEnv[key] = value;
		}
	}
	return docsEnv;
};

const POSITIVE_INTEGER = /^[1-9]\d*$/;

/** `PROVISIONER_DRAIN_MS` of the API (default 20 min). */
export const provisionerDrainMs = (
	apiEnv: Readonly<Record<string, string | undefined>>
): number => {
	const raw = apiEnv.PROVISIONER_DRAIN_MS?.trim();
	if (!raw) {
		return DEFAULT_PROVISIONER_DRAIN_MS;
	}
	if (!POSITIVE_INTEGER.test(raw)) {
		throw new Error(
			`PROVISIONER_DRAIN_MS must be a positive integer (got "${raw}")`
		);
	}
	return Number(raw);
};

/**
 * Plan-time warnings: a shared Hetzner project for the platform and the
 * customer VMs (v3 H4: one abusive tenant could get the whole project
 * locked), and local Alchemy state without backups (v3 H13).
 */
export const platformWarnings = (
	env: NodeJS.ProcessEnv,
	backup: BackupConfig | null
): string[] => {
	const warnings: string[] = [];
	const provisionerToken = optional(env, "PROVISIONER_HCLOUD_TOKEN");
	if (!provisionerToken || provisionerToken === optional(env, "HCLOUD_TOKEN")) {
		warnings.push(
			"PROVISIONER_HCLOUD_TOKEN is not set to a separate Hetzner project: customer VMs share the platform's project, so an abuse lock on one tenant locks the platform too. Create a dedicated customer project."
		);
	}
	const state = (optional(env, "ALCHEMY_STATE") ?? "local").toLowerCase();
	if (state === "local" && !backup) {
		warnings.push(
			"Game-server Alchemy state is local (ALCHEMY_STATE=local) and PLATFORM_BACKUP_S3_* is not set: losing the state Volume orphans every customer server. Use ALCHEMY_STATE=postgres or configure backups."
		);
	}
	const turnstileSiteKey =
		optional(env, "TURNSTILE_SITE_KEY") ??
		optional(env, "NEXT_PUBLIC_TURNSTILE_SITE_KEY");
	if (optional(env, "TURNSTILE_SECRET_KEY") && !turnstileSiteKey) {
		warnings.push(
			"TURNSTILE_SECRET_KEY is set without NEXT_PUBLIC_TURNSTILE_SITE_KEY: the verification widget cannot render, so Turnstile stays off. Set the site key too."
		);
	}
	return warnings;
};

/** The locations of a network zone (for messages). */
const zoneLocations = (zone: NetworkZone): string =>
	LOCATION_LIST.filter((location) => location.networkZone === zone)
		.map((location) => location.id)
		.join(", ");

/**
 * v5 plan-time warnings (separate from {@link platformWarnings}): missing
 * production wiring (B8) and wakers outside the launch zones (H5).
 */
export const launchWarnings = (
	env: NodeJS.ProcessEnv,
	inputs: { docsHost: string | undefined; wakers: WakerInputs }
): string[] => {
	const warnings: string[] = [];
	if (!optional(env, "RESEND_API_KEY")) {
		warnings.push(
			"RESEND_API_KEY is not set: the production API requires email verification but can only write the verification links to its log, so nobody can finish signing up. Set RESEND_API_KEY and EMAIL_FROM."
		);
	} else if (!optional(env, "EMAIL_FROM")) {
		warnings.push(
			"EMAIL_FROM is not set: verification emails go out from the API's default sender. Set it to an address of a domain verified in Resend."
		);
	}
	if (!(inputs.docsHost || optional(env, "NEXT_PUBLIC_DOCS_URL"))) {
		warnings.push(
			"PLATFORM_DOCS_HOST is not set: the docs site is not deployed and the web app's Docs links have no target. Set PLATFORM_DOCS_HOST (e.g. docs.<domain>) or NEXT_PUBLIC_DOCS_URL."
		);
	}
	for (const node of inputs.wakers.nodes) {
		const zone = networkZoneOf(node.location);
		if (
			!(LAUNCH_WAKER_NETWORK_ZONES as readonly NetworkZone[]).includes(zone)
		) {
			warnings.push(
				`Waker in ${node.location}: network zone ${zone} (${zoneLocations(zone)}) is not a launch zone; its VM is a fixed monthly cost. Deploy it only once the zone has a paid static-IP server.`
			);
		}
	}
	return warnings;
};

export const readPlatformInputs = (
	env: NodeJS.ProcessEnv = process.env
): PlatformInputs => {
	const domain = normalizeDomain(requireEnv(env, "PLATFORM_DOMAIN"));
	const appHost = optional(env, "PLATFORM_APP_HOST") ?? `app.${domain}`;
	const apiHost = optional(env, "PLATFORM_API_HOST") ?? `api.${domain}`;
	const stateVolumeGb = Number(env.PLATFORM_STATE_VOLUME_GB || "20");
	if (!Number.isInteger(stateVolumeGb) || stateVolumeGb < 10) {
		throw new Error("PLATFORM_STATE_VOLUME_GB must be an integer >= 10");
	}
	const wakers = readWakerInputs(env);
	const collectedApiEnv = collectApiEnv(env, { apiHost, appHost });
	const apiEnv = {
		...collectedApiEnv,
		...wakerLocationsEnv(collectedApiEnv, wakers),
	};
	const backup = readBackupInputs(env);
	const docsHost = optional(env, "PLATFORM_DOCS_HOST")?.toLowerCase();
	const wakersHere = platformOwnsWakers(env);
	return {
		acmeEmail: optional(env, "PLATFORM_ACME_EMAIL"),
		apiEnv,
		apiHost,
		appHost,
		backup,
		destroyState: env.PLATFORM_DESTROY_STATE === "true",
		dnsZone: optional(env, "PLATFORM_DNS_ZONE"),
		dnsZoneId: optional(env, "PLATFORM_DNS_ZONE_ID"),
		docsEnv: docsHost ? collectDocsEnv(env, { docsHost }) : null,
		docsHost,
		domain,
		gitToken: optional(env, "PLATFORM_GIT_TOKEN"),
		hostKeys: hostKeysEnabled(env),
		location: optional(env, "PLATFORM_LOCATION") ?? "nbg1",
		release:
			optional(env, "PLATFORM_RELEASE") ??
			optional(env, "GITHUB_SHA") ??
			new Date().toISOString(),
		repoRef: optional(env, "PLATFORM_REPO_REF") ?? "main",
		repoUrl: requireEnv(env, "PLATFORM_REPO_URL"),
		serverType: optional(env, "PLATFORM_SERVER_TYPE") ?? "cpx32",
		sshAllowedCidrs: splitList(env.PLATFORM_SSH_ALLOWED_CIDRS),
		sshKeys: splitList(env.PLATFORM_SSH_KEYS),
		stateVolumeGb,
		stopTimeoutSec: supervisorStopTimeoutSec(provisionerDrainMs(apiEnv)),
		wakers,
		wakersHere,
		wakerTypeConfigured: configuredWakerTypeLocations(env),
		warnings: [
			...platformWarnings(env, backup),
			...launchWarnings(env, { docsHost, wakers }),
			...observabilityWarnings(apiEnv),
			...(wakers.nodes.length > 0 && !wakersHere
				? [
						"PLATFORM_WAKER_LOCATIONS: the wakers are deployed by the CustomerBase stack (customer project, PROVISIONER_HCLOUD_TOKEN), because a Floating IP can only be assigned to a server of its own project. This stack no longer declares them; a waker it declared before is removed. Deploy CustomerBase with the waker variables.",
					]
				: []),
		],
		webEnv: collectWebEnv(env, { apiHost, docsHost }),
	};
};

const toBase64Json = (value: Record<string, string>): string =>
	Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/**
 * v5 H6: the game-server DNS zone (`GS_DNS_ZONE`) must exist in the
 * customer project, because the provisioner looks it up with that token.
 * Checked at plan time so a wrong project fails the platform deploy with a
 * readable message instead of every game server deploy.
 */
const checkGameDnsZone = (apiEnv: Record<string, string>) =>
	apiEnv.GS_DNS_ZONE
		? lookupZone(apiEnv.GS_DNS_ZONE, {
				token: apiEnv.HCLOUD_TOKEN,
				zoneIdOverride: apiEnv.GS_DNS_ZONE_ID,
			}).pipe(Effect.asVoid)
		: Effect.void;

/** A records of the platform hosts (app, api and docs) in PLATFORM_DNS_ZONE. */
const declarePlatformDns = Effect.fn(function* (
	inputs: PlatformInputs,
	controlIpv4: Output<string>,
	labels: Record<string, string>
) {
	if (!inputs.dnsZone) {
		return;
	}
	const zone = yield* lookupZone(inputs.dnsZone, {
		zoneIdOverride: inputs.dnsZoneId,
	});
	const hosts: [string, string][] = [
		["AppDns", inputs.appHost],
		["ApiDns", inputs.apiHost],
	];
	if (inputs.docsHost) {
		hosts.push(["DocsDns", inputs.docsHost]);
	}
	for (const [id, host] of hosts) {
		const suffix = `.${zone.name}`;
		if (!(host === zone.name || host.endsWith(suffix))) {
			throw new Error(`${host} is not inside DNS zone ${zone.name}`);
		}
		const name = host === zone.name ? "@" : host.slice(0, -suffix.length);
		yield* RecordSet(id, {
			labels,
			name,
			records: [{ value: controlIpv4 as unknown as string }],
			ttl: 300,
			type: "A",
			zone: { zoneId: zone.zoneId },
		});
	}
});

/** Logical id of the control VM (also the input of its host key derivation). */
export const CONTROL_VM_ID = "control";
/** Comment of the control VM's host key. */
export const CONTROL_HOST_KEY_COMMENT = "alchemy-control";

/**
 * v7 L5: one persisted seed per stack, one derived key per VM (none when
 * off). The seed is declared even when off, so turning INFRA_HOST_KEYS on
 * later finds it in state: the wrapped userData then resolves at plan time
 * and the VMs are replaced (not updated in place with cloud-init's random
 * keys still on them). An unused seed changes nothing the VMs see.
 */
const declarePlatformHostKeys = (enabled: boolean) =>
	Effect.gen(function* () {
		const hostKeySeed = yield* declareHostKeySeed;
		if (!enabled) {
			return { controlHostKey: undefined, hostKeySeed: undefined };
		}
		return {
			controlHostKey: hostKeyFor(
				hostKeySeed,
				CONTROL_VM_ID,
				CONTROL_HOST_KEY_COMMENT
			),
			hostKeySeed,
		};
	});

/** The control VM's user data; without a host key exactly the v6 script (no replacement). */
const controlUserData = (hostKey: Output<HostKey> | undefined): string =>
	hostKey
		? (mapOutput(hostKey, (key) =>
				firstBootUserData(controlPlaneUserData(), key)
			) as unknown as string)
		: controlPlaneUserData();

const platformProgram = Effect.gen(function* () {
	const inputs = yield* Effect.sync(() => readPlatformInputs());
	for (const warning of inputs.warnings) {
		yield* Effect.logWarning(warning);
	}
	yield* checkGameDnsZone(inputs.apiEnv);
	const wakerNodes = inputs.wakersHere
		? yield* planWakerNodes({
				configured: inputs.wakerTypeConfigured,
				token: process.env.HCLOUD_TOKEN?.trim(),
				wakers: inputs.wakers,
			})
		: [];
	const labels = { "alchemy-game-cloud/role": "control-plane" };

	const firewall = yield* Firewall("ControlFirewall", {
		labels,
		rules: [
			{ direction: "in", port: "80", protocol: "tcp", sourceIps: ANYWHERE },
			{ direction: "in", port: "443", protocol: "tcp", sourceIps: ANYWHERE },
			{ direction: "in", port: "443", protocol: "udp", sourceIps: ANYWHERE },
			{ direction: "in", protocol: "icmp", sourceIps: ANYWHERE },
			{
				description: "SSH (alchemy deploys, operators)",
				direction: "in",
				port: "22",
				protocol: "tcp",
				sourceIps:
					inputs.sshAllowedCidrs.length > 0 ? inputs.sshAllowedCidrs : ANYWHERE,
			},
		],
	});

	const sshKeys: SshKey[] = [];
	for (const [index, publicKey] of inputs.sshKeys.entries()) {
		sshKeys.push(
			yield* SshKey(`ControlOperatorKey${index}`, { labels, publicKey })
		);
	}

	const { controlHostKey, hostKeySeed } = yield* declarePlatformHostKeys(
		inputs.hostKeys
	);
	const pinControl = hostPublicKeyOf(controlHostKey);

	const control = yield* Server(CONTROL_VM_ID, {
		deleteProtection: true,
		firewalls: [firewall],
		image: "ubuntu-24.04",
		labels,
		location: inputs.location,
		serverType: inputs.serverType,
		sshKeys,
		userData: controlUserData(controlHostKey),
	});

	// Attached through the Volume's own `server` (and the supervisor's
	// MountVolume binding), not `Server({ volumes })`: a create-first Server
	// replacement could not attach a Volume still held by the old VM, and a
	// Volume without `server` detaches itself on any update (e.g. a resize).
	// Hetzner rejects `location` together with `server`; the Volume lives in
	// the Server's location.
	const stateVolume = yield* Volume("State", {
		automount: false,
		format: "ext4",
		labels,
		server: control,
		size: inputs.stateVolumeGb,
	}).pipe(RemovalPolicy.retain(!inputs.destroyState));

	const controlIpv4 = control.ipv4 as unknown as Output<string>;

	const web = yield* Website.Nextjs("Web", {
		env: inputs.webEnv,
		rootDir: "apps/web",
		server: control,
		...pinControl,
	});

	// v5 B8: the docs site next to the web app (Caddy serves docs.<domain>).
	const docs = inputs.docsEnv
		? yield* DocsSite("Docs", {
				env: inputs.docsEnv,
				server: control,
				...pinControl,
			})
		: undefined;

	// Values that depend on resource outputs are folded in lazily.
	const apiEnvB64 = mapOutput(controlIpv4, (ip) =>
		toBase64Json({
			...inputs.apiEnv,
			// Game VMs only accept SSH (alchemy agent deploys) from here.
			GS_SSH_ALLOWED_CIDRS: inputs.apiEnv.GS_SSH_ALLOWED_CIDRS ?? `${ip}/32`,
		})
	);

	const supervisor = yield* PlatformSupervisor.pipe(
		Effect.provideService(PlatformDeployment, {
			env: {
				PLATFORM_ACME_EMAIL: inputs.acmeEmail ?? "",
				PLATFORM_API_ENV_B64: apiEnvB64,
				PLATFORM_API_HOST: inputs.apiHost,
				PLATFORM_APP_HOST: inputs.appHost,
				// Restic + Mongo credentials of the backup timers ("" = off).
				...(inputs.docsHost
					? {
							PLATFORM_DOCS_HOST: inputs.docsHost,
							PLATFORM_DOCS_PORT: String(DOCS_PORT),
						}
					: {}),
				PLATFORM_BACKUP_ENV_B64: inputs.backup
					? Buffer.from(
							JSON.stringify({
								config: inputs.backup,
								databaseUrl: inputs.apiEnv.DATABASE_URL,
							}),
							"utf8"
						).toString("base64")
					: "",
				PLATFORM_GIT_TOKEN: inputs.gitToken ?? "",
				PLATFORM_RELEASE: inputs.release,
				PLATFORM_REPO_REF: inputs.repoRef,
				PLATFORM_REPO_URL: inputs.repoUrl,
				PLATFORM_STOP_TIMEOUT_SEC: String(inputs.stopTimeoutSec),
			},
			...pinControl,
			server: control,
			volume: stateVolume,
		})
	);

	const wakers: Record<string, Record<string, unknown>> = {};
	const wakerToken = inputs.wakers.token;
	if (wakerToken) {
		for (const node of wakerNodes) {
			wakers[node.location] = yield* deployWaker(node, {
				apiHost: inputs.apiHost,
				sshAllowedCidrs: inputs.sshAllowedCidrs,
				sshKeys,
				token: wakerToken,
				...(hostKeySeed ? { hostKeySeed } : {}),
			});
		}
	}

	yield* declarePlatformDns(inputs, controlIpv4, labels);

	return {
		apiUrl: `https://${inputs.apiHost}`,
		appUrl: `https://${inputs.appHost}`,
		controlIpv4: control.ipv4,
		controlIpv6: control.ipv6,
		controlServerId: control.id,
		/** v5 B8: the docs site, null when PLATFORM_DOCS_HOST is not set. */
		docsUnit: docs?.service?.unitName ?? null,
		docsUrl: inputs.docsHost ? `https://${inputs.docsHost}` : null,
		/** v7 L5: the control VM's pinned host key; null without INFRA_HOST_KEYS. */
		...hostKeyOutputs(controlHostKey),
		stateVolumeId: stateVolume.id,
		supervisorUnit: supervisor.unitName,
		/** Waker VMs by location (wake-on-connect); empty when CustomerBase owns them. */
		wakers,
		webUnit: web.service?.unitName ?? null,
		webUrl: web.url,
	};
});

export default Stack(
	PLATFORM_STACK_NAME,
	{
		// RandomProvider: the v7 L5 host key seed (`Random("HostKeySeed")`).
		providers: Layer.mergeAll(providers(), RandomProvider()),
		state: stateLayer(),
	},
	platformProgram
);
