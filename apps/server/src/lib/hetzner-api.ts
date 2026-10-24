import type { HetznerBudget } from "./hetzner-budget";
import { createLogger } from "./logger";

const log = createLogger("hetzner-api");

export const HETZNER_API_URL = "https://api.hetzner.cloud/v1";
const REQUEST_TIMEOUT_MS = 15_000;
/** Hetzner's maximum page size. */
const PER_PAGE = 50;
/** Upper bound of pages read from one list endpoint (2500 items). */
const MAX_PAGES = 50;

export class HetznerRequestError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "HetznerRequestError";
		this.status = status;
	}
}

export interface HetznerReader {
	/** Total entries of a list endpoint (one request with `per_page=1`). */
	count: (path: string) => Promise<number>;
	/** GET `path` (relative to /v1) and return the parsed JSON. */
	get: (path: string) => Promise<unknown>;
	/** Every item of a list endpoint's `key` array (paginated). */
	list: (path: string, key: string) => Promise<unknown[]>;
}

interface Pagination {
	next_page?: number | null;
	total_entries?: number | null;
}

function paginationOf(body: unknown): Pagination {
	const meta = (body as { meta?: { pagination?: Pagination } } | null)?.meta;
	return meta?.pagination ?? {};
}

function withQuery(path: string, query: Record<string, string>): string {
	const separator = path.includes("?") ? "&" : "?";
	return `${path}${separator}${new URLSearchParams(query).toString()}`;
}

/**
 * Minimal read-only Hetzner Cloud client (availability, capacity gauge).
 * The token never appears in errors or logs.
 */
export function createHetznerReader(options: {
	baseUrl?: string;
	/** v5 M3: every response's `RateLimit-*` headers are reported here. */
	budget?: Pick<HetznerBudget, "observe">;
	fetch?: typeof fetch;
	token: string;
}): HetznerReader {
	const fetchImpl = options.fetch ?? fetch;
	const baseUrl = options.baseUrl ?? HETZNER_API_URL;
	const get = async (path: string): Promise<unknown> => {
		const response = await fetchImpl(`${baseUrl}${path}`, {
			headers: { Authorization: `Bearer ${options.token}` },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		options.budget?.observe(response.headers);
		if (!response.ok) {
			const text = (await response.text().catch(() => "")).slice(0, 300);
			log.warn("hetzner request failed", { path, status: response.status });
			throw new HetznerRequestError(
				`Hetzner GET ${path.split("?")[0]} answered ${response.status}${text ? `: ${text}` : ""}`,
				response.status
			);
		}
		return await response.json();
	};
	return {
		async count(path) {
			const body = await get(withQuery(path, { page: "1", per_page: "1" }));
			const total = paginationOf(body).total_entries;
			return typeof total === "number" && total >= 0 ? total : 0;
		},
		get,
		async list(path, key) {
			const items: unknown[] = [];
			for (let page = 1; page <= MAX_PAGES; page += 1) {
				const body = await get(
					withQuery(path, { page: String(page), per_page: String(PER_PAGE) })
				);
				const chunk = (body as Record<string, unknown> | null)?.[key];
				if (Array.isArray(chunk)) {
					items.push(...chunk);
				}
				if (!paginationOf(body).next_page) {
					break;
				}
			}
			return items;
		},
	};
}
