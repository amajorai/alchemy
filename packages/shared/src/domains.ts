import { z } from "zod";

import type { GameId } from "./games";

/**
 * Vanity subdomains and custom domains (v4 F5).
 *
 * Subdomain: every server can claim one label, giving `<label>.<GS_DNS_ZONE>`
 * (an A record to the Floating IPv4, plus AAAA while running when the VM has
 * IPv6). It replaces the default `<slug>.<zone>` record name in the stack
 * (`GS_HOSTNAME_LABEL`; the slug record is kept as well so old addresses
 * keep working). For Minecraft Java an SRV record
 * `_minecraft._tcp.<label>.<zone>` (priority 0, weight 5, port 25565,
 * target `<label>.<zone>`) is created too, so players can type the bare
 * hostname even if the port ever differs. Requires `GS_DNS_ZONE` on the
 * platform; without it the feature is hidden (`CatalogFeatures.vanityDomains`).
 *
 * Custom domains: the owner adds `play.example.com`; the control plane
 * answers with a TXT verification record (`_alchemy-verify.<host>` =
 * `alchemy-verify=<token>`) and CNAME guidance (`<host>` CNAME
 * `<label|slug>.<zone>`). A verifier job (every 5 min for pending domains,
 * daily for verified ones) uses `dns.resolveTxt` and `dns.resolveCname`;
 * a verified domain is shown as the connect address. Players connecting
 * through a CNAME to the A record need no SRV (port 25565 is the default);
 * for other ports the guidance includes the SRV record to create.
 *
 *   GET    /api/subdomains/:label/available     -> SubdomainAvailability       (signed in; rate limited)
 *   PATCH  /api/servers/:id { subdomain }       -> GameServerDto               [settings]  (null removes; network redeploy)
 *   GET    /api/servers/:id/domains             -> DomainsResponse             [settings]
 *   POST   /api/servers/:id/domains  AddCustomDomainInput -> CustomDomainDto  [settings]
 *   POST   /api/servers/:id/domains/:host/verify -> CustomDomainDto            [settings]  (check now)
 *   DELETE /api/servers/:id/domains/:host       -> { ok }                      [settings]
 */

export const SUBDOMAIN_MIN_CHARS = 3;
export const SUBDOMAIN_MAX_CHARS = 32;
export const MAX_CUSTOM_DOMAINS_PER_SERVER = 3;
/** Verification token bytes (base64url in the TXT value). */
export const DOMAIN_VERIFY_TOKEN_BYTES = 16;
export const DOMAIN_VERIFY_RECORD_PREFIX = "_alchemy-verify";
export const DOMAIN_VERIFY_VALUE_PREFIX = "alchemy-verify=";
/** Pending domains are re-checked this often; unverified after the TTL they become `failed`. */
export const DOMAIN_VERIFY_INTERVAL_MS = 5 * 60_000;
export const DOMAIN_PENDING_TTL_MS = 7 * 24 * 60 * 60_000;
/** Verified domains are re-checked daily; 3 consecutive misses mark them `failed`. */
export const DOMAIN_RECHECK_INTERVAL_MS = 24 * 60 * 60_000;
export const DOMAIN_MAX_RECHECK_FAILURES = 3;
/** TTL of records the stack creates. */
export const DNS_RECORD_TTL_SECONDS = 60;

/**
 * Labels nobody can claim: platform hosts, common service names and
 * confusables. Compared after lowercasing. The default `<slug>` names
 * (`mc-xxxxxx`, ...) are also refused (see {@link isReservedSubdomain}).
 */
export const RESERVED_SUBDOMAINS = [
	"admin",
	"api",
	"app",
	"assets",
	"auth",
	"billing",
	"blog",
	"cdn",
	"console",
	"dashboard",
	"dev",
	"docs",
	"ftp",
	"help",
	"imap",
	"mail",
	"mc",
	"minecraft",
	"mx",
	"ns",
	"ns1",
	"ns2",
	"panel",
	"play",
	"pop",
	"root",
	"sftp",
	"smtp",
	"ssh",
	"staging",
	"static",
	"status",
	"support",
	"test",
	"waker",
	"www",
] as const;

const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** Default slugs: `<game prefix>-<6 chars>`; never claimable as vanity labels. */
const DEFAULT_SLUG = /^(mc|mcbe|tf2|cs2)-[a-z0-9]{4,16}$/;
const DOUBLE_HYPHEN = /--/;
const TRAILING_DOT = /\.$/;

export function isReservedSubdomain(label: string): boolean {
	const lower = label.toLowerCase();
	return (
		(RESERVED_SUBDOMAINS as readonly string[]).includes(lower) ||
		DEFAULT_SLUG.test(lower)
	);
}

/** Syntax only (length, a-z0-9 and inner hyphens, no `--` punycode-like labels). */
export function isValidSubdomainSyntax(label: string): boolean {
	return (
		label.length >= SUBDOMAIN_MIN_CHARS &&
		label.length <= SUBDOMAIN_MAX_CHARS &&
		LABEL.test(label) &&
		!DOUBLE_HYPHEN.test(label)
	);
}

export const SubdomainSchema = z
	.string()
	.trim()
	.toLowerCase()
	.refine(isValidSubdomainSyntax, {
		message: `Use ${SUBDOMAIN_MIN_CHARS}-${SUBDOMAIN_MAX_CHARS} lowercase letters, digits or single hyphens`,
	})
	.refine((label) => !isReservedSubdomain(label), {
		message: "This name is reserved",
	});

export const SubdomainAvailabilitySchema = z.object({
	available: z.boolean(),
	/** Full hostname it would get (`<label>.<zone>`); null when the platform has no DNS zone. */
	hostname: z.string().nullable(),
	label: z.string(),
	reason: z.enum(["invalid", "reserved", "taken"]).nullable(),
});
export type SubdomainAvailability = z.infer<typeof SubdomainAvailabilitySchema>;

// ---------------------------------------------------------------------------
// SRV
// ---------------------------------------------------------------------------

/** SRV service/protocol per game (only Minecraft Java clients resolve SRV). */
export const SRV_SERVICES: Partial<
	Record<GameId, { protocol: "tcp" | "udp"; service: string }>
> = {
	"minecraft-java": { protocol: "tcp", service: "_minecraft" },
};

/** SRV record name (relative label) for a game, e.g. `_minecraft._tcp.<label>`; null when unused. */
export function srvRecordLabel(gameId: GameId, label: string): string | null {
	const srv = SRV_SERVICES[gameId];
	return srv ? `${srv.service}._${srv.protocol}.${label}` : null;
}

/** SRV record value (`priority weight port target.`), as Hetzner DNS expects it. */
export function srvRecordValue(port: number, target: string): string {
	return `0 5 ${port} ${target.endsWith(".") ? target : `${target}.`}`;
}

// ---------------------------------------------------------------------------
// Custom domains
// ---------------------------------------------------------------------------

const HOSTNAME =
	/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A custom domain host: lowercase FQDN, at least two labels, no trailing dot. */
export const CustomDomainHostSchema = z
	.string()
	.trim()
	.toLowerCase()
	.transform((host) => host.replace(TRAILING_DOT, ""))
	.refine((host) => HOSTNAME.test(host), {
		message: "Enter a domain like play.example.com",
	});

export const CustomDomainStatusSchema = z.enum([
	/** Waiting for the TXT record. */
	"pending",
	/** TXT matches and the CNAME (or A record) points at the server. */
	"verified",
	/** TXT matches but the host does not point at the server yet. */
	"misconfigured",
	/** Not verified within DOMAIN_PENDING_TTL_MS, or lost verification. */
	"failed",
]);
export type CustomDomainStatus = z.infer<typeof CustomDomainStatusSchema>;

export const DnsRecordGuidanceSchema = z.object({
	/** Relative to the customer's zone is not known, so the full name is given. */
	name: z.string(),
	type: z.enum(["TXT", "CNAME", "SRV", "A"]),
	value: z.string(),
});
export type DnsRecordGuidance = z.infer<typeof DnsRecordGuidanceSchema>;

export const CustomDomainDtoSchema = z.object({
	createdAt: z.string(),
	host: z.string(),
	lastCheckedAt: z.string().nullable(),
	/** Human readable result of the last check. */
	lastError: z.string().nullable(),
	/** Records the customer must create (TXT first, then CNAME/SRV). */
	records: z.array(DnsRecordGuidanceSchema),
	status: CustomDomainStatusSchema,
	verifiedAt: z.string().nullable(),
});
export type CustomDomainDto = z.infer<typeof CustomDomainDtoSchema>;

export const DomainsResponseSchema = z.object({
	domains: z.array(CustomDomainDtoSchema),
	/** The server's platform hostname (`<label|slug>.<zone>`); null without a DNS zone. */
	platformHostname: z.string().nullable(),
	subdomain: z.string().nullable(),
});
export type DomainsResponse = z.infer<typeof DomainsResponseSchema>;

export const AddCustomDomainInputSchema = z.object({
	host: CustomDomainHostSchema,
});
export type AddCustomDomainInput = z.input<typeof AddCustomDomainInputSchema>;

/** `_alchemy-verify.<host>`. */
export function verificationRecordName(host: string): string {
	return `${DOMAIN_VERIFY_RECORD_PREFIX}.${host}`;
}

/** `alchemy-verify=<token>`. */
export function verificationRecordValue(token: string): string {
	return `${DOMAIN_VERIFY_VALUE_PREFIX}${token}`;
}

/** Whether any TXT chunk set (as `dns.resolveTxt` returns: string[][]) carries the token. */
export function txtRecordsMatch(
	records: readonly (readonly string[])[],
	token: string
): boolean {
	const expected = verificationRecordValue(token);
	return records.some((chunks) => chunks.join("") === expected);
}

/** A custom domain may not be inside the platform zone (that is what subdomains are for). */
export function isInsideZone(host: string, zone: string): boolean {
	const normalizedZone = zone.toLowerCase().replace(TRAILING_DOT, "");
	return host === normalizedZone || host.endsWith(`.${normalizedZone}`);
}
