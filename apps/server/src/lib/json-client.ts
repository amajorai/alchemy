import type { z } from "zod";

import { ApiHttpError, notFound } from "./errors";
import { createLogger, errorMessage } from "./logger";
import { LruCache } from "./lru-cache";

const log = createLogger("upstream");
const REQUEST_TIMEOUT_MS = 10_000;

export interface JsonClientOptions {
	baseUrl: string;
	cacheEntries: number;
	fetch?: typeof fetch;
	headers?: Record<string, string>;
	/** Error code / service name for 502s (e.g. "curseforge"). */
	name: string;
}

/** Cached JSON GETs against one upstream API (search proxies, v4 F6). */
export class JsonClient {
	private readonly options: JsonClientOptions;
	private readonly cache: LruCache<unknown>;
	private readonly fetchImpl: typeof fetch;

	constructor(options: JsonClientOptions) {
		this.options = options;
		this.cache = new LruCache(options.cacheEntries);
		this.fetchImpl = options.fetch ?? fetch;
	}

	private unavailable(): ApiHttpError {
		return new ApiHttpError(
			502,
			`${this.options.name}_unavailable`,
			`${this.options.name} could not be reached, try again later`
		);
	}

	async get<S extends z.ZodType>(
		path: string,
		schema: S,
		ttlMs: number
	): Promise<z.infer<S>> {
		const cached = this.cache.get(path);
		if (cached !== undefined) {
			return cached as z.infer<S>;
		}
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
				headers: { Accept: "application/json", ...this.options.headers },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			log.warn("upstream request failed", {
				error: errorMessage(error),
				path,
				upstream: this.options.name,
			});
			throw this.unavailable();
		}
		if (response.status === 404) {
			throw notFound(`Not found on ${this.options.name}`);
		}
		if (!response.ok) {
			log.warn("upstream error response", {
				path,
				status: response.status,
				upstream: this.options.name,
			});
			throw this.unavailable();
		}
		const parsed = schema.safeParse(await response.json().catch(() => null));
		if (!parsed.success) {
			log.warn("unexpected upstream response", {
				path,
				upstream: this.options.name,
			});
			throw this.unavailable();
		}
		this.cache.set(path, parsed.data, ttlMs);
		return parsed.data;
	}

	/** `Location` of a redirecting GET (not followed), or null. */
	async redirectTarget(path: string): Promise<string | null> {
		try {
			const response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
				headers: this.options.headers,
				method: "GET",
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			await response.body?.cancel().catch(() => undefined);
			if (response.status >= 300 && response.status < 400) {
				return response.headers.get("location");
			}
			return null;
		} catch (error) {
			log.warn("upstream redirect failed", {
				error: errorMessage(error),
				path,
				upstream: this.options.name,
			});
			throw this.unavailable();
		}
	}
}
