import { Effect } from "effect";

const HETZNER_API = "https://api.hetzner.cloud/v1";
const TRAILING_DOT = /\.$/;

export interface ResolvedZone {
	/** Apex name of the Hetzner DNS zone that holds the records. */
	readonly name: string;
	/** Record-name prefix inside the zone (e.g. "play" for `<x>.play.example.com` in `example.com`), "" when the domain is the apex. */
	readonly prefix: string;
	readonly zoneId: number;
}

export const normalizeDomain = (domain: string): string =>
	domain.trim().toLowerCase().replace(TRAILING_DOT, "");

/**
 * Candidate apex zones for a (possibly sub-) domain, longest first:
 * "play.example.com" -> ["play.example.com", "example.com"].
 */
export const zoneCandidates = (domain: string): string[] => {
	const labels = normalizeDomain(domain).split(".");
	return labels
		.slice(0, Math.max(0, labels.length - 1))
		.map((_, i) => labels.slice(i).join("."));
};

/** Relative record name for `<label>.<domain>` inside `zone`. */
export const recordName = (label: string, zone: ResolvedZone): string =>
	zone.prefix === "" ? label : `${label}.${zone.prefix}`;

interface ApiZone {
	id: number;
	name: string;
}

const fetchZone = async (
	nameOrId: string,
	token: string
): Promise<ApiZone | undefined> => {
	const response = await fetch(
		`${HETZNER_API}/zones/${encodeURIComponent(nameOrId)}`,
		{ headers: { Authorization: `Bearer ${token}` } }
	);
	if (response.status === 404) {
		return;
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(
			`Hetzner DNS zone lookup for "${nameOrId}" failed: ${response.status} ${body.slice(0, 300)}`
		);
	}
	const json = (await response.json()) as {
		zone?: { id?: number; name?: string };
	};
	if (typeof json.zone?.id !== "number" || typeof json.zone.name !== "string") {
		throw new Error(`Unexpected Hetzner zone response for "${nameOrId}"`);
	}
	return { id: json.zone.id, name: json.zone.name };
};

const toResolved = (domain: string, zone: ApiZone): ResolvedZone => {
	if (domain === zone.name) {
		return { name: zone.name, prefix: "", zoneId: zone.id };
	}
	const suffix = `.${zone.name}`;
	if (!domain.endsWith(suffix)) {
		throw new Error(`Domain "${domain}" is not inside zone "${zone.name}"`);
	}
	return {
		name: zone.name,
		prefix: domain.slice(0, -suffix.length),
		zoneId: zone.id,
	};
};

const resolveById = async (
	domain: string,
	rawId: string,
	token: string | undefined
): Promise<ResolvedZone> => {
	const zoneId = Number(rawId);
	if (!Number.isInteger(zoneId)) {
		throw new Error(`Zone id override "${rawId}" is not a number`);
	}
	if (!token) {
		// Without a token we cannot ask Hetzner which apex the id belongs to;
		// assume the configured domain is the apex itself.
		return { name: domain, prefix: "", zoneId };
	}
	const zone = await fetchZone(String(zoneId), token);
	if (!zone) {
		throw new Error(`Hetzner DNS zone ${zoneId} not found`);
	}
	return toResolved(domain, zone);
};

const resolveByName = async (
	domain: string,
	token: string | undefined
): Promise<ResolvedZone> => {
	const candidates = zoneCandidates(domain);
	if (candidates.length === 0) {
		throw new Error(`"${domain}" is not a valid DNS domain`);
	}
	if (!token) {
		throw new Error(
			`HCLOUD_TOKEN is required to look up the Hetzner DNS zone for "${domain}"`
		);
	}
	// Lookups are independent; the most specific existing zone wins.
	const found = await Promise.all(
		candidates.map((candidate) => fetchZone(candidate, token))
	);
	const zone = found.find((item) => item !== undefined);
	if (!zone) {
		throw new Error(
			`No Hetzner DNS zone found for "${domain}" (tried ${candidates.join(", ")}). Create the zone in Hetzner DNS first.`
		);
	}
	return toResolved(domain, zone);
};

/**
 * Look up an EXISTING Hetzner DNS zone that contains `domain` (Hetzner zones
 * are apex-only; `domain` may be a subdomain such as "play.example.com").
 * The zone is never created or deleted by our stacks: it is shared by every
 * game server and the platform, so records reference it by id
 * (`{ zoneId }`) instead of declaring a `Hetzner.Zone` resource that
 * `alchemy destroy` would delete.
 *
 * Runs at plan time with `HCLOUD_TOKEN` (the provisioner always runs the CLI
 * with CI=true + HCLOUD_TOKEN). `zoneIdOverride` pins the zone id.
 */
export const lookupZone = (
	domain: string,
	options: { token?: string; zoneIdOverride?: string } = {}
): Effect.Effect<ResolvedZone> =>
	Effect.tryPromise({
		catch: (cause) =>
			cause instanceof Error ? cause : new Error(String(cause)),
		try: () => {
			const normalized = normalizeDomain(domain);
			const token = options.token ?? process.env.HCLOUD_TOKEN;
			return options.zoneIdOverride
				? resolveById(normalized, options.zoneIdOverride, token)
				: resolveByName(normalized, token);
		},
	}).pipe(Effect.orDie);
