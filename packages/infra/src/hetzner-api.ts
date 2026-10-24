/**
 * Minimal client for the Hetzner Cloud API, used at plan time by the
 * stacks (existing waker types, control-plane address, stock) and by the
 * operator scripts (`scripts/hetzner-preflight.ts`,
 * `scripts/check-unit-economics.ts`; `scripts/heal-game-firewalls.ts` is
 * the only writer, via {@link hetznerPost}). Side-effect free: nothing runs on
 * import and `fetch` is injectable for tests.
 */

export const HETZNER_API_URL = "https://api.hetzner.cloud/v1";

/** Page size of list endpoints (Hetzner's maximum). */
const PER_PAGE = 50;
/** Upper bound of pages read from one list endpoint (2500 items). */
const MAX_PAGES = 50;
const ERROR_BODY_LIMIT = 300;

export type FetchLike = (
	input: string,
	init?: { body?: string; headers?: Record<string, string>; method?: string }
) => Promise<Response>;

export interface HetznerClientOptions {
	/** Base URL (tests); default {@link HETZNER_API_URL}. */
	readonly baseUrl?: string;
	readonly fetch?: FetchLike;
	readonly token: string;
}

export class HetznerApiError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "HetznerApiError";
		this.status = status;
	}
}

const buildUrl = (
	baseUrl: string,
	path: string,
	query: Record<string, string | number | undefined>
): string => {
	const url = new URL(`${baseUrl}${path}`);
	for (const [key, value] of Object.entries(query)) {
		if (value !== undefined && value !== "") {
			url.searchParams.set(key, String(value));
		}
	}
	return url.toString();
};

/** `GET <path>` with the token; throws {@link HetznerApiError} on non-2xx. */
export async function hetznerGet(
	path: string,
	options: HetznerClientOptions,
	query: Record<string, string | number | undefined> = {}
): Promise<unknown> {
	if (!options.token) {
		throw new Error(`A Hetzner API token is required for GET ${path}`);
	}
	const doFetch = options.fetch ?? (fetch as unknown as FetchLike);
	const response = await doFetch(
		buildUrl(options.baseUrl ?? HETZNER_API_URL, path, query),
		{
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${options.token}`,
			},
			method: "GET",
		}
	);
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new HetznerApiError(
			`Hetzner GET ${path} failed: ${response.status} ${body.slice(0, ERROR_BODY_LIMIT)}`,
			response.status
		);
	}
	return response.json();
}

/** `POST <path>` with a JSON body; throws {@link HetznerApiError} on non-2xx. */
export async function hetznerPost(
	path: string,
	options: HetznerClientOptions,
	body: unknown
): Promise<unknown> {
	if (!options.token) {
		throw new Error(`A Hetzner API token is required for POST ${path}`);
	}
	const doFetch = options.fetch ?? (fetch as unknown as FetchLike);
	const response = await doFetch(
		buildUrl(options.baseUrl ?? HETZNER_API_URL, path, {}),
		{
			body: JSON.stringify(body),
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${options.token}`,
				"Content-Type": "application/json",
			},
			method: "POST",
		}
	);
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw new HetznerApiError(
			`Hetzner POST ${path} failed: ${response.status} ${text.slice(0, ERROR_BODY_LIMIT)}`,
			response.status
		);
	}
	return response.json();
}

interface Paginated {
	meta?: { pagination?: { next_page?: number | null } | null } | null;
}

/**
 * Every item of a paginated list endpoint (`key` is the array property,
 * e.g. `"servers"`), following `meta.pagination.next_page`.
 */
export async function hetznerList<T>(
	path: string,
	key: string,
	options: HetznerClientOptions,
	query: Record<string, string | number | undefined> = {}
): Promise<T[]> {
	const items: T[] = [];
	let page: number | null = 1;
	for (let read = 0; page !== null && read < MAX_PAGES; read += 1) {
		// biome-ignore lint/performance/noAwaitInLoops: pages are sequential (next_page comes from the previous one)
		const body = (await hetznerGet(path, options, {
			...query,
			page,
			per_page: PER_PAGE,
		})) as Paginated & Record<string, unknown>;
		const list = body[key];
		if (!Array.isArray(list)) {
			throw new Error(`Hetzner GET ${path}: response has no "${key}" array`);
		}
		items.push(...(list as T[]));
		page = body.meta?.pagination?.next_page ?? null;
	}
	return items;
}

/** Hetzner label selector from `{ key: value }` pairs (`a=b,c=d`). */
export const labelSelector = (labels: Record<string, string>): string =>
	Object.entries(labels)
		.map(([key, value]) => `${key}=${value}`)
		.join(",");
