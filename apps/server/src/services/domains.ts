import { randomBytes } from "node:crypto";
import { promises as dnsPromises } from "node:dns";

import { platformHostname } from "@alchemy/db/dto";
import {
	type CustomDomainFields,
	GameServer,
	type GameServerDoc,
	type GameServerFields,
} from "@alchemy/db/models/game-server.model";
import {
	acquirePlatformLock,
	releasePlatformLock,
} from "@alchemy/db/models/platform-lock.model";
import {
	type CustomDomainDto,
	type CustomDomainStatus,
	type DnsRecordGuidance,
	DOMAIN_MAX_RECHECK_FAILURES,
	DOMAIN_PENDING_TTL_MS,
	DOMAIN_RECHECK_INTERVAL_MS,
	DOMAIN_VERIFY_INTERVAL_MS,
	DOMAIN_VERIFY_TOKEN_BYTES,
	type DomainsResponse,
	isInsideZone,
	isReservedSubdomain,
	isValidSubdomainSyntax,
	MAX_CUSTOM_DOMAINS_PER_SERVER,
	type SubdomainAvailability,
	srvRecordLabel,
	srvRecordValue,
	txtRecordsMatch,
	verificationRecordName,
	verificationRecordValue,
} from "@alchemy/shared/domains";
import { getGame } from "@alchemy/shared/games";
import type { QueryFilter } from "mongoose";

import { badRequest, conflict, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { ServerStore } from "./server-store";

const log = createLogger("domains");

/** The DNS lookups the verifier needs (injectable for tests). */
export interface DomainResolver {
	resolve4: (host: string) => Promise<string[]>;
	resolveCname: (host: string) => Promise<string[]>;
	resolveTxt: (host: string) => Promise<string[][]>;
}

export const systemResolver: DomainResolver = {
	resolve4: (host) => dnsPromises.resolve4(host),
	resolveCname: (host) => dnsPromises.resolveCname(host),
	resolveTxt: (host) => dnsPromises.resolveTxt(host),
};

const VERIFIER_TICK_MS = 60_000;
const VERIFIER_LOCK = "domain-verifier";
const VERIFIER_LEASE_MS = 10 * 60_000;
const TRAILING_DOT = /\.$/;
const DNS_MISSING = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

const iso = (date: Date | null | undefined): string | null =>
	date ? new Date(date).toISOString() : null;

const isDuplicateKey = (error: unknown): boolean =>
	(error as { code?: number } | null)?.code === 11_000;

const normalizeHost = (host: string): string =>
	host.toLowerCase().replace(TRAILING_DOT, "");

/** Whether a vanity label could be claimed (syntax, reserved, taken). */
export async function subdomainAvailability(
	label: string,
	dnsZone: string | null,
	exceptServerId?: string
): Promise<SubdomainAvailability> {
	const lower = label.trim().toLowerCase();
	const hostname = dnsZone ? `${lower}.${dnsZone}` : null;
	if (!isValidSubdomainSyntax(lower)) {
		return { available: false, hostname, label: lower, reason: "invalid" };
	}
	if (isReservedSubdomain(lower)) {
		return { available: false, hostname, label: lower, reason: "reserved" };
	}
	// Deleted servers release their label (server-delete); one still being
	// destroyed keeps it until its DNS records are gone.
	const taken = await GameServer.exists({
		status: { $ne: "deleted" },
		subdomain: lower,
		...(exceptServerId ? { _id: { $ne: exceptServerId } } : {}),
	}).exec();
	return taken
		? { available: false, hostname, label: lower, reason: "taken" }
		: { available: true, hostname, label: lower, reason: null };
}

/**
 * Where a custom domain's CNAME points: the server's `<slug>.<zone>`, which
 * never changes and is never reused. The vanity label can be released and
 * claimed by another server, so a CNAME to it could be taken over.
 */
export function cnameTarget(
	server: Pick<GameServerDoc, "slug">,
	dnsZone: string | null
): string | null {
	return dnsZone ? `${server.slug}.${dnsZone}` : null;
}

/** Records the customer creates for a domain (TXT first, then where it points). */
export function domainRecords(
	server: Pick<GameServerDoc, "gameId" | "ipv4" | "slug" | "subdomain">,
	domain: Pick<CustomDomainFields, "host" | "verifyToken">,
	dnsZone: string | null
): DnsRecordGuidance[] {
	const records: DnsRecordGuidance[] = [
		{
			name: verificationRecordName(domain.host),
			type: "TXT",
			value: verificationRecordValue(domain.verifyToken),
		},
	];
	const target = cnameTarget(server, dnsZone);
	if (target) {
		records.push({ name: domain.host, type: "CNAME", value: target });
	} else if (server.ipv4) {
		records.push({ name: domain.host, type: "A", value: server.ipv4 });
	}
	const game = getGame(server.gameId);
	const gamePort =
		game?.ports.find((port) => port.name === "game") ?? game?.ports[0];
	const srv = gamePort ? srvRecordLabel(server.gameId, domain.host) : null;
	// Minecraft resolves SRV; only needed when the port is not the default.
	if (srv && gamePort && gamePort.port !== 25_565) {
		records.push({
			name: srv,
			type: "SRV",
			value: srvRecordValue(gamePort.port, domain.host),
		});
	}
	return records;
}

export function toCustomDomainDto(
	server: Pick<GameServerDoc, "gameId" | "ipv4" | "slug" | "subdomain">,
	domain: CustomDomainFields,
	dnsZone: string | null
): CustomDomainDto {
	return {
		createdAt: iso(domain.createdAt) ?? new Date(0).toISOString(),
		host: domain.host,
		lastCheckedAt: iso(domain.lastCheckedAt),
		lastError: domain.lastError ?? null,
		records: domainRecords(server, domain, dnsZone),
		status: domain.status,
		verifiedAt: iso(domain.verifiedAt),
	};
}

export function domainsResponse(
	server: GameServerDoc,
	dnsZone: string | null
): DomainsResponse {
	return {
		domains: (server.customDomains ?? []).map((domain) =>
			toCustomDomainDto(server, domain, dnsZone)
		),
		platformHostname: platformHostname(server, dnsZone),
		subdomain: server.subdomain ?? null,
	};
}

interface CheckOutcome {
	error: string | null;
	status: CustomDomainStatus;
}

/**
 * Check one domain: the TXT record must carry the token, and the host must
 * CNAME to the server's slug hostname ({@link cnameTarget}) or resolve (A)
 * to the server's IPv4.
 */
export async function checkDomain(
	resolver: DomainResolver,
	server: Pick<GameServerDoc, "ipv4" | "slug" | "subdomain">,
	domain: Pick<CustomDomainFields, "host" | "verifyToken">,
	dnsZone: string | null
): Promise<CheckOutcome> {
	let txt: string[][] = [];
	try {
		txt = await resolver.resolveTxt(verificationRecordName(domain.host));
	} catch (error) {
		return { error: dnsError(error, "TXT"), status: "pending" };
	}
	if (!txtRecordsMatch(txt, domain.verifyToken)) {
		return {
			error: "The TXT record does not contain the verification value yet",
			status: "pending",
		};
	}
	const target = cnameTarget(server, dnsZone);
	if (target) {
		try {
			const cnames = await resolver.resolveCname(domain.host);
			if (cnames.some((name) => normalizeHost(name) === target)) {
				return { error: null, status: "verified" };
			}
		} catch {
			// No CNAME: an A record to the server's address is fine too.
		}
	}
	if (server.ipv4) {
		try {
			const addresses = await resolver.resolve4(domain.host);
			if (addresses.includes(server.ipv4)) {
				return { error: null, status: "verified" };
			}
		} catch (error) {
			return { error: dnsError(error, "A/CNAME"), status: "misconfigured" };
		}
	}
	return {
		error: target
			? `${domain.host} must be a CNAME to ${target}`
			: `${domain.host} must point at ${server.ipv4 ?? "the server's address"}`,
		status: "misconfigured",
	};
}

function dnsError(error: unknown, kind: string): string {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code === "string" && DNS_MISSING.has(code)) {
		return `No ${kind} record found yet`;
	}
	return `DNS lookup failed: ${errorMessage(error)}`;
}

/**
 * Servers whose claim on `host` is stale: deleted (or being deleted), or the
 * entry failed, or it stayed unverified past `expired`.
 */
function staleClaimFilter(
	host: string,
	expired: Date
): QueryFilter<GameServerFields> {
	return {
		$or: [
			{ status: { $in: ["deleted", "deleting"] } },
			{
				customDomains: {
					$elemMatch: {
						$or: [
							{ status: "failed" },
							{
								createdAt: { $lt: expired },
								status: { $in: ["pending", "misconfigured"] },
							},
						],
						host,
					},
				},
			},
		],
	};
}

/**
 * Custom domains of servers (v4 F5): add / remove / check now, plus the
 * verifier loop (pending every DOMAIN_VERIFY_INTERVAL_MS, verified ones
 * daily; a platform lock keeps one instance checking).
 */
export class DomainService {
	private readonly resolver: DomainResolver;
	private readonly store: ServerStore;
	private readonly dnsZone: string | null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	readonly instanceId =
		`domains:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
	lastTickAt: Date | null = null;

	constructor(options: {
		dnsZone: string | null;
		resolver?: DomainResolver;
		store: ServerStore;
	}) {
		this.dnsZone = options.dnsZone;
		this.resolver = options.resolver ?? systemResolver;
		this.store = options.store;
	}

	get intervalMs(): number {
		return VERIFIER_TICK_MS;
	}

	async add(server: GameServerDoc, host: string): Promise<GameServerDoc> {
		if (this.dnsZone && isInsideZone(host, this.dnsZone)) {
			throw badRequest(
				`Use the subdomain setting for names under ${this.dnsZone}`
			);
		}
		const domains = server.customDomains ?? [];
		if (domains.some((entry) => entry.host === host)) {
			return server;
		}
		if (domains.length >= MAX_CUSTOM_DOMAINS_PER_SERVER) {
			throw conflict(
				`At most ${MAX_CUSTOM_DOMAINS_PER_SERVER} custom domains per server`,
				"domain_limit"
			);
		}
		const domain: CustomDomainFields = {
			createdAt: new Date(),
			failures: 0,
			host,
			lastCheckedAt: null,
			lastError: null,
			status: "pending",
			verifiedAt: null,
			verifyToken: randomBytes(DOMAIN_VERIFY_TOKEN_BYTES).toString("base64url"),
		};
		const push = () =>
			this.store.update(
				server._id.toString(),
				{ $push: { customDomains: domain } },
				{ "customDomains.host": { $ne: host } }
			);
		try {
			return (await push()) ?? server;
		} catch (error) {
			if (!isDuplicateKey(error)) {
				throw error;
			}
		}
		// Held by another server: a stale claim (deleted server, failed or
		// expired unverified entry) gives way once; a live one is a conflict.
		if (await this.releaseStaleClaim(server, host)) {
			try {
				return (await push()) ?? server;
			} catch (error) {
				if (!isDuplicateKey(error)) {
					throw error;
				}
			}
		}
		throw conflict(
			"That domain is already used by another server",
			"domain_taken"
		);
	}

	/**
	 * Pull `host` from the server that holds it when that claim is stale: the
	 * holder is deleted / being deleted, or its entry failed, or it never
	 * verified within DOMAIN_PENDING_TTL_MS. The filter repeats the condition
	 * so a verification racing the pull keeps the domain. Returns whether a
	 * claim was released.
	 */
	private async releaseStaleClaim(
		server: Pick<GameServerDoc, "_id">,
		host: string,
		now = new Date()
	): Promise<boolean> {
		const expired = new Date(now.getTime() - DOMAIN_PENDING_TTL_MS);
		const holder = await GameServer.findOne({
			_id: { $ne: server._id },
			"customDomains.host": host,
			...staleClaimFilter(host, expired),
		})
			.select({ _id: 1 })
			.lean()
			.exec();
		if (!holder) {
			return false;
		}
		const released = await this.store.update(
			holder._id.toString(),
			{ $pull: { customDomains: { host } } },
			staleClaimFilter(host, expired)
		);
		if (released) {
			log.info("released a stale custom domain claim", {
				host,
				serverId: holder._id.toString(),
			});
		}
		return released !== null;
	}

	async remove(server: GameServerDoc, host: string): Promise<GameServerDoc> {
		if (!(server.customDomains ?? []).some((domain) => domain.host === host)) {
			throw notFound("Domain not found");
		}
		const updated = await this.store.update(server._id.toString(), {
			$pull: { customDomains: { host } },
		});
		return updated ?? server;
	}

	/** Check a domain now and store the outcome. */
	async verify(server: GameServerDoc, host: string, now = new Date()) {
		const domain = (server.customDomains ?? []).find((d) => d.host === host);
		if (!domain) {
			throw notFound("Domain not found");
		}
		const updated = await this.recordCheck(server, domain, now);
		return updated ?? server;
	}

	private async recordCheck(
		server: GameServerDoc,
		domain: CustomDomainFields,
		now: Date
	): Promise<GameServerDoc | null> {
		const outcome = await checkDomain(
			this.resolver,
			server,
			domain,
			this.dnsZone
		);
		const set: Record<string, unknown> = {
			"customDomains.$.lastCheckedAt": now,
			"customDomains.$.lastError": outcome.error,
		};
		if (outcome.status === "verified") {
			set["customDomains.$.status"] = "verified";
			set["customDomains.$.failures"] = 0;
			if (domain.status !== "verified") {
				set["customDomains.$.verifiedAt"] = now;
			}
		} else if (domain.status === "verified") {
			// A verified domain fails only after repeated misses.
			const failures = (domain.failures ?? 0) + 1;
			set["customDomains.$.failures"] = failures;
			if (failures >= DOMAIN_MAX_RECHECK_FAILURES) {
				set["customDomains.$.status"] = "failed";
			}
		} else if (
			now.getTime() - new Date(domain.createdAt).getTime() >
			DOMAIN_PENDING_TTL_MS
		) {
			set["customDomains.$.status"] = "failed";
		} else {
			set["customDomains.$.status"] = outcome.status;
		}
		return await this.store.update(
			server._id.toString(),
			{ $set: set },
			{ "customDomains.host": domain.host }
		);
	}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			this.tick().catch((error) =>
				log.warn("domain verifier tick failed", { error: errorMessage(error) })
			);
		}, VERIFIER_TICK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Check every domain that is due. Returns the number checked. */
	async tick(now = new Date()): Promise<number> {
		if (this.running) {
			return 0;
		}
		this.running = true;
		try {
			if (
				!(await acquirePlatformLock(
					VERIFIER_LOCK,
					this.instanceId,
					VERIFIER_LEASE_MS,
					now
				))
			) {
				return 0;
			}
			const pendingBefore = new Date(now.getTime() - DOMAIN_VERIFY_INTERVAL_MS);
			const verifiedBefore = new Date(
				now.getTime() - DOMAIN_RECHECK_INTERVAL_MS
			);
			const servers = await GameServer.find({
				customDomains: {
					$elemMatch: {
						$or: [
							{
								lastCheckedAt: { $in: [null] },
								status: { $in: ["pending", "misconfigured"] },
							},
							{
								lastCheckedAt: { $lte: pendingBefore },
								status: { $in: ["pending", "misconfigured"] },
							},
							{ lastCheckedAt: { $lte: verifiedBefore }, status: "verified" },
						],
					},
				},
				status: { $ne: "deleted" },
			})
				.limit(200)
				.exec();
			let checked = 0;
			for (const server of servers) {
				for (const domain of server.customDomains ?? []) {
					const last = domain.lastCheckedAt
						? new Date(domain.lastCheckedAt).getTime()
						: 0;
					const due =
						domain.status === "verified"
							? last <= verifiedBefore.getTime()
							: domain.status !== "failed" && last <= pendingBefore.getTime();
					if (!due) {
						continue;
					}
					try {
						await this.recordCheck(server, domain, now);
						checked += 1;
					} catch (error) {
						log.warn("domain check failed", {
							error: errorMessage(error),
							host: domain.host,
						});
					}
				}
			}
			this.lastTickAt = new Date();
			return checked;
		} finally {
			await releasePlatformLock(VERIFIER_LOCK, this.instanceId).catch(
				() => undefined
			);
			this.running = false;
		}
	}
}
