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
 *   Per PLATFORM_WAKER_LOCATIONS entry (wake-on-connect, F1; v5 H5: at most
 *   one per network zone, a Floating IP can be routed to any VM of its zone):
 *     Hetzner.Firewall "WakerFirewall-<loc>" (every catalog game port, ICMP, 22 tcp)
 *     Hetzner.Server   "Waker-<loc>"         (an existing waker keeps its type;
 *                                             a new one gets the first in-stock
 *                                             candidate of WAKER_SERVER_TYPE_CANDIDATES)
 *     WakerService     "WakerService-<loc>"  (apps/waker, systemd unit)
 *
 * All inputs come from process.env at deploy time — see README.md.
 */
import type { HetznerServerTypesResponse } from "@alchemy/shared/availability";
import { HetznerServerTypesResponseSchema } from "@alchemy/shared/availability";
import { parseBackupS3Config } from "@alchemy/shared/backups-offsite";
import type { LocationId, NetworkZone } from "@alchemy/shared/plans";
import {
	EU_LOCATIONS,
	LAUNCH_WAKER_NETWORK_ZONES,
	LOCATION_LIST,
	LocationIdSchema,
	NetworkZoneSchema,
	networkZoneOf,
} from "@alchemy/shared/plans";
import { wakerListenPorts } from "@alchemy/shared/waker";
import { wakerNodeToken } from "@alchemy/shared/waker-token";
import {
	WakerDeployment,
	wakerServiceFor,
	wakerServiceId,
} from "@alchemy/waker/service";
import { RemovalPolicy, Stack } from "alchemy";
import {
	Firewall,
	type FirewallRule,
	providers,
	RecordSet,
	Server,
	SshKey,
	Volume,
	Website,
} from "alchemy/Hetzner";
import type { Output } from "alchemy/Output";
import { map as mapOutput } from "alchemy/Output";
import { Effect } from "effect";

import { controlPlaneUserData, wakerUserData } from "./cloud-init";
import { lookupZone, normalizeDomain } from "./dns";
import { DOCS_PORT, DocsSite } from "./docs-site";
import type { HetznerClientOptions } from "./hetzner-api";
import { hetznerGet, hetznerList, labelSelector } from "./hetzner-api";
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
import {
	pickServerType,
	WAKER_SERVER_TYPE_CANDIDATES,
	ZONE_WAKER_LOCATION,
} from "./server-types";
import { stateLayer } from "./state";
import { buildWakerBundle } from "./waker-bundle";

export const PLATFORM_STACK_NAME = "Platform";

const LIST_SEPARATOR = /[,\n]/;
const ANYWHERE = ["0.0.0.0/0", "::/0"];

/** Variables copied verbatim from the deploy environment into the API env. */
const API_PASSTHROUGH = [
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"GOOGLE_GENERATIVE_AI_API_KEY",
	"ALCHEMY_STATE",
	"ALCHEMY_STATE_URL",
	// Shared secret of the internal waker API (also written to every waker).
	"WAKER_TOKEN",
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

/** Waker server type where none is configured: cost-optimized CX in the EU, CPX elsewhere. */
export const DEFAULT_WAKER_SERVER_TYPE_EU = "cx23";
export const DEFAULT_WAKER_SERVER_TYPE_OTHER = "cpx11";
const MIN_WAKER_TOKEN_LENGTH = 32;
const SERVER_TYPE = /^[a-z0-9-]{2,32}$/;

export interface WakerNodeInputs {
	readonly location: LocationId;
	readonly serverType: string;
}

export interface WakerInputs {
	/** One waker VM per location, in the order given. Empty = wake-on-connect off. */
	readonly nodes: WakerNodeInputs[];
	/** Shared secret (WAKER_TOKEN); set whenever `nodes` is not empty. */
	readonly token: string | undefined;
}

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
	return apiEnv;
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

const defaultWakerServerType = (location: LocationId): string =>
	(EU_LOCATIONS as readonly LocationId[]).includes(location)
		? DEFAULT_WAKER_SERVER_TYPE_EU
		: DEFAULT_WAKER_SERVER_TYPE_OTHER;

/**
 * `PLATFORM_WAKER_SERVER_TYPE`: one type for every waker (`cpx22`) or
 * per-location overrides (`fsn1=cx23,ash=cpx21`); unlisted locations keep
 * the default.
 */
const parseWakerServerTypes = (
	value: string | undefined
): { all: string | undefined; byLocation: Map<LocationId, string> } => {
	const byLocation = new Map<LocationId, string>();
	let all: string | undefined;
	for (const item of splitList(value)) {
		const [left, right] = item.split("=", 2).map((part) => part.trim());
		const type = right ?? left ?? "";
		if (!SERVER_TYPE.test(type)) {
			throw new Error(
				`PLATFORM_WAKER_SERVER_TYPE: "${type}" is not a Hetzner server type`
			);
		}
		if (right === undefined) {
			all = type;
			continue;
		}
		const location = LocationIdSchema.safeParse(left);
		if (!location.success) {
			throw new Error(
				`PLATFORM_WAKER_SERVER_TYPE: unknown location "${left ?? ""}"`
			);
		}
		byLocation.set(location.data, type);
	}
	return { all, byLocation };
};

/** One entry of `PLATFORM_WAKER_LOCATIONS`: a location, or a network zone name. */
const parseWakerLocation = (item: string): LocationId => {
	const lowered = item.toLowerCase();
	const zone = NetworkZoneSchema.safeParse(lowered);
	if (zone.success) {
		return ZONE_WAKER_LOCATION[zone.data];
	}
	const parsed = LocationIdSchema.safeParse(lowered);
	if (!parsed.success) {
		throw new Error(
			`PLATFORM_WAKER_LOCATIONS: unknown location "${item}" (expected one of ${LocationIdSchema.options.join(", ")}, or a network zone: ${NetworkZoneSchema.options.join(", ")})`
		);
	}
	return parsed.data;
};

/**
 * v5 H5: a Floating IP can be routed to any VM in its network zone, so one
 * waker per zone serves every location of it. Two wakers in one zone would
 * double the fixed cost and split the servers between them.
 */
const assertOneWakerPerZone = (locations: readonly LocationId[]): void => {
	const byZone = new Map<NetworkZone, LocationId>();
	for (const location of locations) {
		const zone = networkZoneOf(location);
		const other = byZone.get(zone);
		if (other) {
			throw new Error(
				`PLATFORM_WAKER_LOCATIONS: ${other} and ${location} are both in network zone ${zone}; one waker serves every location of a zone, list only one of them`
			);
		}
		byZone.set(zone, location);
	}
};

/** Parse the wake-on-connect inputs (PLATFORM_WAKER_LOCATIONS, PLATFORM_WAKER_SERVER_TYPE, WAKER_TOKEN). */
export const readWakerInputs = (env: NodeJS.ProcessEnv): WakerInputs => {
	const locations: LocationId[] = [];
	for (const item of splitList(env.PLATFORM_WAKER_LOCATIONS)) {
		const location = parseWakerLocation(item);
		if (!locations.includes(location)) {
			locations.push(location);
		}
	}
	assertOneWakerPerZone(locations);
	const token = optional(env, "WAKER_TOKEN");
	if (locations.length > 0 && (token?.length ?? 0) < MIN_WAKER_TOKEN_LENGTH) {
		throw new Error(
			`WAKER_TOKEN (at least ${MIN_WAKER_TOKEN_LENGTH} characters) is required when PLATFORM_WAKER_LOCATIONS is set`
		);
	}
	const types = parseWakerServerTypes(env.PLATFORM_WAKER_SERVER_TYPE);
	return {
		nodes: locations.map((location) => ({
			location,
			serverType:
				types.byLocation.get(location) ??
				types.all ??
				defaultWakerServerType(location),
		})),
		token,
	};
};

/** Locations whose waker type was set with PLATFORM_WAKER_SERVER_TYPE (explicit wins). */
export const configuredWakerTypeLocations = (
	env: NodeJS.ProcessEnv
): LocationId[] => {
	const types = parseWakerServerTypes(env.PLATFORM_WAKER_SERVER_TYPE);
	return types.all
		? [...LocationIdSchema.options]
		: [...types.byLocation.keys()];
};

/**
 * v5 H5: the type each waker is deployed with. An explicitly configured
 * type wins; otherwise an existing waker keeps the type it runs (a type
 * change replaces the VM: new id, every Floating IP must be re-pointed);
 * a new waker gets the first in-stock candidate of
 * {@link WAKER_SERVER_TYPE_CANDIDATES} (the static default without stock
 * data).
 */
export const resolveWakerNodes = (
	nodes: readonly WakerNodeInputs[],
	context: {
		readonly configured: readonly LocationId[];
		readonly existing: Readonly<Partial<Record<LocationId, string>>>;
		readonly now?: Date;
		readonly stock: HetznerServerTypesResponse | undefined;
	}
): WakerNodeInputs[] =>
	nodes.map((node) => {
		if (context.configured.includes(node.location)) {
			return node;
		}
		const existing = context.existing[node.location];
		if (existing) {
			return { ...node, serverType: existing };
		}
		if (!context.stock) {
			return node;
		}
		return {
			...node,
			serverType: pickServerType(
				WAKER_SERVER_TYPE_CANDIDATES[node.location],
				node.location,
				context.stock,
				context.now
			),
		};
	});

interface ApiServer {
	labels?: Record<string, string>;
	server_type?: { name?: string };
}

/** Server types of the existing waker VMs in the platform project, by location. */
export async function fetchExistingWakerTypes(
	options: HetznerClientOptions
): Promise<Partial<Record<LocationId, string>>> {
	const servers = await hetznerList<ApiServer>("/servers", "servers", options, {
		label_selector: labelSelector({ "alchemy-game-cloud/role": "waker" }),
	});
	const types: Partial<Record<LocationId, string>> = {};
	for (const server of servers) {
		const location = LocationIdSchema.safeParse(
			server.labels?.["alchemy-game-cloud/location"]
		);
		const type = server.server_type?.name;
		if (location.success && type) {
			types[location.data] = type;
		}
	}
	return types;
}

/** Live stock of every server type (`GET /v1/server_types`). */
export async function fetchServerTypeStock(
	options: HetznerClientOptions
): Promise<HetznerServerTypesResponse> {
	return HetznerServerTypesResponseSchema.parse(
		await hetznerGet("/server_types", options, { per_page: 50 })
	);
}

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
	const apiEnv = collectApiEnv(env, { apiHost, appHost });
	const backup = readBackupInputs(env);
	const docsHost = optional(env, "PLATFORM_DOCS_HOST")?.toLowerCase();
	const wakers = readWakerInputs(env);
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
		wakerTypeConfigured: configuredWakerTypeLocations(env),
		warnings: [
			...platformWarnings(env, backup),
			...launchWarnings(env, { docsHost, wakers }),
		],
		webEnv: collectWebEnv(env, { apiHost, docsHost }),
	};
};

const toBase64Json = (value: Record<string, string>): string =>
	Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** Inbound rules of a waker VM: every catalog game port, ICMP, SSH for deploys. */
export const wakerFirewallRules = (
	sshAllowedCidrs: readonly string[]
): FirewallRule[] => [
	...wakerListenPorts().map(
		(port): FirewallRule => ({
			description: `game ${port.port}/${port.protocol}`,
			direction: "in",
			port: String(port.port),
			protocol: port.protocol,
			sourceIps: ANYWHERE,
		})
	),
	{ direction: "in", protocol: "icmp", sourceIps: ANYWHERE },
	{
		description: "SSH (alchemy deploys, operators)",
		direction: "in",
		port: "22",
		protocol: "tcp",
		sourceIps: sshAllowedCidrs.length > 0 ? [...sshAllowedCidrs] : ANYWHERE,
	},
];

/**
 * Logical ids of one location's waker resources. Alchemy keys a stack's
 * resources by id regardless of type, so they must be pairwise distinct
 * (a Service sharing the Server's id would silently resolve to the Server).
 */
export const wakerResourceIds = (location: string) => ({
	firewall: `WakerFirewall-${location}`,
	server: `Waker-${location}`,
	service: wakerServiceId(location),
});

/** One waker VM + firewall + unit for a location. */
const deployWaker = (
	node: WakerNodeInputs,
	shared: {
		apiHost: string;
		sshAllowedCidrs: readonly string[];
		sshKeys: SshKey[];
		token: string;
	}
) =>
	Effect.gen(function* () {
		const labels = {
			"alchemy-game-cloud/location": node.location,
			"alchemy-game-cloud/role": "waker",
		};
		const ids = wakerResourceIds(node.location);
		const firewall = yield* Firewall(ids.firewall, {
			labels,
			rules: wakerFirewallRules(shared.sshAllowedCidrs),
		});
		const server = yield* Server(ids.server, {
			firewalls: [firewall],
			image: "ubuntu-24.04",
			labels,
			location: node.location,
			serverType: node.serverType,
			sshKeys: shared.sshKeys,
			userData: wakerUserData(),
		});
		const bundleDir = yield* buildWakerBundle;
		yield* wakerServiceFor(node.location).pipe(
			Effect.provideService(WakerDeployment, {
				bundleDir,
				env: {
					WAKER_CONTROL_PLANE_URL: `https://${shared.apiHost}`,
					WAKER_INTERFACE: "eth0",
					WAKER_LOCATION: node.location,
					WAKER_LOG_LEVEL: "info",
					// Saves the metadata lookup; the waker falls back to it.
					WAKER_SERVER_ID: mapOutput(
						server.id as unknown as Output<number>,
						String
					),
					// Only this waker's derived credential, never the master token.
					WAKER_TOKEN: mapOutput(server.id as unknown as Output<number>, (id) =>
						wakerNodeToken(shared.token, node.location, id)
					),
				},
				server,
			})
		);
		return { ipv4: server.ipv4, serverId: server.id };
	});

/**
 * v5 H5: waker types at plan time (existing type kept, in-stock candidate
 * for a new one). A failed lookup is a warning, never a failed deploy: the
 * configured/static types are used instead.
 */
const planWakerNodes = (inputs: PlatformInputs) =>
	Effect.gen(function* () {
		const token = process.env.HCLOUD_TOKEN?.trim();
		const { nodes } = inputs.wakers;
		if (!(token && inputs.wakers.token) || nodes.length === 0) {
			return nodes;
		}
		const lookup = yield* Effect.tryPromise(() =>
			Promise.all([
				fetchExistingWakerTypes({ token }),
				fetchServerTypeStock({ token }),
			])
		).pipe(
			Effect.catch((error) =>
				Effect.logWarning(
					`Waker type lookup failed, using the configured/default types: ${String(error)}`
				).pipe(Effect.as(undefined))
			)
		);
		if (!lookup) {
			return nodes;
		}
		const [existing, stock] = lookup;
		return resolveWakerNodes(nodes, {
			configured: inputs.wakerTypeConfigured,
			existing,
			stock,
		});
	});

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

const platformProgram = Effect.gen(function* () {
	const inputs = yield* Effect.sync(() => readPlatformInputs());
	for (const warning of inputs.warnings) {
		yield* Effect.logWarning(warning);
	}
	yield* checkGameDnsZone(inputs.apiEnv);
	const wakerNodes = yield* planWakerNodes(inputs);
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

	const control = yield* Server("control", {
		deleteProtection: true,
		firewalls: [firewall],
		image: "ubuntu-24.04",
		labels,
		location: inputs.location,
		serverType: inputs.serverType,
		sshKeys,
		userData: controlPlaneUserData(),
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
	});

	// v5 B8: the docs site next to the web app (Caddy serves docs.<domain>).
	const docs = inputs.docsEnv
		? yield* DocsSite("Docs", { env: inputs.docsEnv, server: control })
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
			server: control,
			volume: stateVolume,
		})
	);

	const wakers: Record<string, { ipv4: unknown; serverId: unknown }> = {};
	const wakerToken = inputs.wakers.token;
	if (wakerToken) {
		for (const node of wakerNodes) {
			wakers[node.location] = yield* deployWaker(node, {
				apiHost: inputs.apiHost,
				sshAllowedCidrs: inputs.sshAllowedCidrs,
				sshKeys,
				token: wakerToken,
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
		stateVolumeId: stateVolume.id,
		supervisorUnit: supervisor.unitName,
		/** Waker VMs by location (wake-on-connect). */
		wakers,
		webUnit: web.service?.unitName ?? null,
		webUrl: web.url,
	};
});

export default Stack(
	PLATFORM_STACK_NAME,
	{
		providers: providers(),
		state: stateLayer(),
	},
	platformProgram
);
