/**
 * Public URLs of the deployment (v5 B8, H9). Pure resolvers are exported
 * for tests and for `next.config.ts`; the constants read the inlined
 * `NEXT_PUBLIC_*` values.
 */

/** Docs URL used by `next dev` when NEXT_PUBLIC_DOCS_URL is unset. */
export const LOCAL_DOCS_URL = "http://localhost:4000";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);
const TRAILING_SLASHES = /\/+$/;

export interface SiteEnv {
	ALLOW_LOCAL_DOCS_URL?: string;
	NEXT_PUBLIC_DOCS_URL?: string;
	NEXT_PUBLIC_SITE_URL?: string;
	NODE_ENV?: string;
}

function trimUrl(value: string | undefined): string | null {
	const trimmed = value?.trim().replace(TRAILING_SLASHES, "");
	return trimmed ? trimmed : null;
}

/** Whether a URL points at the local machine. */
export function isLocalUrl(url: string): boolean {
	try {
		return LOCAL_HOSTS.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * The docs site, or null when docs links must be hidden. Development falls
 * back to the local fumadocs server; production never does (B8).
 */
export function resolveDocsUrl(env: SiteEnv): string | null {
	const configured = trimUrl(env.NEXT_PUBLIC_DOCS_URL);
	if (configured) {
		return configured;
	}
	return env.NODE_ENV === "production" ? null : LOCAL_DOCS_URL;
}

/**
 * Build-time guard (`next.config.ts`): a production build must not ship a
 * localhost docs URL unless explicitly allowed for local smoke builds.
 * Returns the problem, or null when the build may proceed.
 */
export function productionDocsUrlProblem(env: SiteEnv): string | null {
	const configured = trimUrl(env.NEXT_PUBLIC_DOCS_URL);
	if (
		env.NODE_ENV !== "production" ||
		!configured ||
		!isLocalUrl(configured) ||
		env.ALLOW_LOCAL_DOCS_URL === "1" ||
		env.ALLOW_LOCAL_DOCS_URL === "true"
	) {
		return null;
	}
	return `NEXT_PUBLIC_DOCS_URL points at ${configured} in a production build. Set it to the deployed docs site (or ALLOW_LOCAL_DOCS_URL=1 for a local smoke build).`;
}

/** Canonical site origin, or null (relative URLs, no indexing). */
export function resolveSiteUrl(env: SiteEnv): string | null {
	return trimUrl(env.NEXT_PUBLIC_SITE_URL);
}

export const DOCS_URL: string | null = resolveDocsUrl({
	NEXT_PUBLIC_DOCS_URL: process.env.NEXT_PUBLIC_DOCS_URL,
	NODE_ENV: process.env.NODE_ENV,
});

export const SITE_URL: string | null = resolveSiteUrl({
	NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
});

/** A page of the docs site (`/docs/...`), or null without a docs URL. */
export function docsHref(path = ""): string | null {
	if (!DOCS_URL) {
		return null;
	}
	return path
		? `${DOCS_URL}${path.startsWith("/") ? "" : "/"}${path}`
		: DOCS_URL;
}

/** Metadata for private pages (dashboard, panel, login…): never indexed (v5 H9). */
export const NO_INDEX = { follow: false, index: false } as const;
