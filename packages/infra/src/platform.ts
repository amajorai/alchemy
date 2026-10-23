/**
 * "Platform" control-plane stack (entrypoint: root `alchemy.run.ts`).
 *
 *   Hetzner.Server "control"  (cpx32, Ubuntu 24.04; cloud-init: git, Bun, Caddy)
 *   Hetzner.Firewall          (80/443 tcp, 443 udp, ICMP, 22 tcp)
 *   Hetzner.Volume "state"    (/mnt/platform: repo checkout + `.alchemy/` state of every game server)
 *   Hetzner.Website.Nextjs    (apps/web, unit on :3000)
 *   PlatformSupervisor        (unit: git checkout + `bun install` + API on :3001 + Caddyfile)
 *   RecordSets app/api        (only when PLATFORM_DNS_ZONE is set)
 *
 * All inputs come from process.env at deploy time — see README.md.
 */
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
import { Effect } from "effect";

import { controlPlaneUserData } from "./cloud-init";
import { lookupZone, normalizeDomain } from "./dns";
import PlatformSupervisor, {
	API_PORT,
	PLATFORM_REPO_DIR,
	PlatformDeployment,
} from "./platform-supervisor";
import { stateLayer } from "./state";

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
];
/** Prefixes copied from the deploy environment into the API env. */
const API_PASSTHROUGH_PREFIXES = [
	"POLAR_",
	"BETTER_AUTH_",
	"BILLING_",
	"PROVISIONER_",
	"GS_",
	"AI_",
	"EVLOG_",
];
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
	readonly destroyState: boolean;
	readonly dnsZone: string | undefined;
	readonly dnsZoneId: string | undefined;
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
}

const optional = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
	env[name]?.trim() || undefined;

const isApiPassthrough = (key: string): boolean =>
	key !== "PROVISIONER_HCLOUD_TOKEN" &&
	(API_PASSTHROUGH.includes(key) ||
		API_PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix)));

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
		BETTER_AUTH_URL: apiUrl,
		CONTROL_PLANE_URL: apiUrl,
		CORS_ORIGIN: appUrl,
		POLAR_SUCCESS_URL: `${appUrl}/dashboard?checkout_id={CHECKOUT_ID}`,
		PROVISIONER_DRIVER: "alchemy",
		PUBLIC_API_URL: apiUrl,
		PUBLIC_WEB_URL: appUrl,
		...passthrough,
		...overrides,
		ALCHEMY_REPO_ROOT: PLATFORM_REPO_DIR,
		HCLOUD_TOKEN:
			optional(env, "PROVISIONER_HCLOUD_TOKEN") ??
			requireEnv(env, "HCLOUD_TOKEN"),
		NODE_ENV: "production",
		PORT: String(API_PORT),
	};
	requireEnv(apiEnv, "DATABASE_URL");
	requireEnv(apiEnv, "BETTER_AUTH_SECRET");
	return apiEnv;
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
	return {
		acmeEmail: optional(env, "PLATFORM_ACME_EMAIL"),
		apiEnv: collectApiEnv(env, { apiHost, appHost }),
		apiHost,
		appHost,
		destroyState: env.PLATFORM_DESTROY_STATE === "true",
		dnsZone: optional(env, "PLATFORM_DNS_ZONE"),
		dnsZoneId: optional(env, "PLATFORM_DNS_ZONE_ID"),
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
	};
};

const toBase64Json = (value: Record<string, string>): string =>
	Buffer.from(JSON.stringify(value), "utf8").toString("base64");

const platformProgram = Effect.gen(function* () {
	const inputs = yield* Effect.sync(() => readPlatformInputs());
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
		env: {
			NEXT_PUBLIC_SERVER_URL: `https://${inputs.apiHost}`,
			NODE_ENV: "production",
		},
		rootDir: "apps/web",
		server: control,
	});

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
				PLATFORM_GIT_TOKEN: inputs.gitToken ?? "",
				PLATFORM_RELEASE: inputs.release,
				PLATFORM_REPO_REF: inputs.repoRef,
				PLATFORM_REPO_URL: inputs.repoUrl,
			},
			server: control,
			volume: stateVolume,
		})
	);

	if (inputs.dnsZone) {
		const zone = yield* lookupZone(inputs.dnsZone, {
			zoneIdOverride: inputs.dnsZoneId,
		});
		for (const [id, host] of [
			["AppDns", inputs.appHost],
			["ApiDns", inputs.apiHost],
		] as const) {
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
	}

	return {
		apiUrl: `https://${inputs.apiHost}`,
		appUrl: `https://${inputs.appHost}`,
		controlIpv4: control.ipv4,
		controlIpv6: control.ipv6,
		controlServerId: control.id,
		stateVolumeId: stateVolume.id,
		supervisorUnit: supervisor.unitName,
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
