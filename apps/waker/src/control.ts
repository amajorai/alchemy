/**
 * Client for the control plane's internal waker API
 * (`GET /internal/waker/v1/assignments`, `POST /internal/waker/v1/wake`).
 * Bearer auth with this waker's derived WAKER_TOKEN; the waker identifies itself with
 * the {@link WAKER_HEADERS}. Requests time out after 10s and transient
 * failures (network, 5xx, 429) are retried with jittered backoff.
 */
import type {
	WakeRequest,
	WakeResponse,
	WakerAssignment,
	WakerAssignmentsResponse,
} from "@alchemy/shared/waker";
import {
	WAKER_ASSIGNMENTS_PATH,
	WAKER_HEADERS,
	WAKER_TOKEN_STALE_HEADER,
	WAKER_WAKE_PATH,
	WakeResponseSchema,
	WakerAssignmentSchema,
	WakerAssignmentsResponseSchema,
} from "@alchemy/shared/waker";
import { z } from "zod";

import { createLogger } from "./log";
import { WAKER_VERSION } from "./version";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 500;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const TRAILING_SLASHES = /\/+$/;

const log = createLogger("control");

/**
 * v7 L3b: logged once per process when the control plane accepted this
 * waker's token only as a `WAKER_TOKEN_PREVIOUS` derivation.
 */
export const STALE_TOKEN_WARNING =
	"control plane is rotating WAKER_TOKEN; redeploy the platform stack";
let staleTokenWarned = false;

/** Warn (once per process) when a response carries {@link WAKER_TOKEN_STALE_HEADER}. */
export const noteStaleToken = (response: Pick<Response, "headers">): void => {
	if (staleTokenWarned || !response.headers.get(WAKER_TOKEN_STALE_HEADER)) {
		return;
	}
	staleTokenWarned = true;
	log.warn(STALE_TOKEN_WARNING, {
		header: WAKER_TOKEN_STALE_HEADER,
	});
};

const field = (item: unknown, key: string): unknown =>
	typeof item === "object" && item !== null
		? (item as Record<string, unknown>)[key]
		: undefined;

/**
 * The assignments response, validated one assignment at a time: an
 * assignment this (separately deployed) waker cannot serve, e.g. of a game
 * newer than its bundled catalog, is logged and dropped instead of failing
 * the whole poll. Every other field is still fully validated.
 */
export const LenientAssignmentsResponseSchema =
	WakerAssignmentsResponseSchema.extend({
		assignments: z.array(z.unknown()),
	}).transform(({ assignments, pollIntervalSeconds }) => {
		const valid: WakerAssignment[] = [];
		for (const item of assignments) {
			const parsed = WakerAssignmentSchema.safeParse(item);
			if (parsed.success) {
				valid.push(parsed.data);
			} else {
				log.warn("ignoring an assignment this waker cannot serve", {
					gameId: field(item, "gameId"),
					ip: field(item, "ip"),
					serverId: field(item, "serverId"),
				});
			}
		}
		return { assignments: valid, pollIntervalSeconds };
	});

/** What the waker needs from the control plane (the dev tool fakes it). */
export interface ControlApi {
	assignments: () => Promise<WakerAssignmentsResponse>;
	wake: (request: WakeRequest) => Promise<WakeResponse>;
}

export class ControlError extends Error {
	readonly retryable: boolean;
	readonly status: number | null;

	constructor(message: string, status: number | null, retryable: boolean) {
		super(message);
		this.name = "ControlError";
		this.status = status;
		this.retryable = retryable;
	}
}

export interface ControlClientOptions {
	attempts?: number;
	baseUrl: string;
	fetch?: typeof fetch;
	location: string;
	/** Hetzner server id of this VM (`0` when unknown, e.g. local dev). */
	serverId: () => number | null;
	timeoutMs?: number;
	token: string;
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

export class ControlClient implements ControlApi {
	private readonly attempts: number;
	private readonly baseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly options: ControlClientOptions;
	private readonly timeoutMs: number;

	constructor(options: ControlClientOptions) {
		this.options = options;
		this.attempts = Math.max(options.attempts ?? DEFAULT_ATTEMPTS, 1);
		this.baseUrl = options.baseUrl.replace(TRAILING_SLASHES, "");
		this.fetchImpl = options.fetch ?? fetch;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	assignments(): Promise<WakerAssignmentsResponse> {
		return this.request(
			"GET",
			WAKER_ASSIGNMENTS_PATH,
			undefined,
			LenientAssignmentsResponseSchema
		);
	}

	wake(request: WakeRequest): Promise<WakeResponse> {
		return this.request("POST", WAKER_WAKE_PATH, request, WakeResponseSchema);
	}

	private headers(hasBody: boolean): Record<string, string> {
		const headers: Record<string, string> = {
			accept: "application/json",
			authorization: `Bearer ${this.options.token}`,
			[WAKER_HEADERS.location]: this.options.location,
			[WAKER_HEADERS.version]: WAKER_VERSION,
		};
		const serverId = this.options.serverId();
		// The control plane rejects a non-positive id; omit it until known.
		if (serverId !== null && serverId > 0) {
			headers[WAKER_HEADERS.serverId] = String(serverId);
		}
		if (hasBody) {
			headers["content-type"] = "application/json";
		}
		return headers;
	}

	private async request<T>(
		method: "GET" | "POST",
		path: string,
		body: unknown,
		schema: z.ZodType<T, unknown>
	): Promise<T> {
		let lastError: ControlError | undefined;
		for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
			try {
				return await this.once(method, path, body, schema);
			} catch (error) {
				lastError =
					error instanceof ControlError
						? error
						: new ControlError(String(error), null, true);
				if (!lastError.retryable || attempt === this.attempts) {
					break;
				}
				const backoff = BASE_BACKOFF_MS * 2 ** (attempt - 1);
				await sleep(backoff / 2 + Math.random() * backoff);
			}
		}
		throw lastError ?? new ControlError("request failed", null, false);
	}

	private async once<T>(
		method: "GET" | "POST",
		path: string,
		body: unknown,
		schema: z.ZodType<T, unknown>
	): Promise<T> {
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}${path}`, {
				body: body === undefined ? undefined : JSON.stringify(body),
				headers: this.headers(body !== undefined),
				method,
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (error) {
			throw new ControlError(
				`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`,
				null,
				true
			);
		}
		noteStaleToken(response);
		const text = await response.text();
		let json: unknown;
		try {
			json = text ? JSON.parse(text) : undefined;
		} catch {
			json = undefined;
		}
		// A well-formed body wins even on 429 (the wake route answers
		// `rate_limited` with retryAfterSeconds).
		const parsed = schema.safeParse(json);
		if (
			parsed.success &&
			(response.ok || response.status === HTTP_TOO_MANY_REQUESTS)
		) {
			return parsed.data;
		}
		const retryable =
			response.status >= HTTP_SERVER_ERROR ||
			response.status === HTTP_TOO_MANY_REQUESTS;
		if (!response.ok) {
			throw new ControlError(
				`${method} ${path} answered ${response.status}: ${text.slice(0, 200)}`,
				response.status,
				retryable
			);
		}
		throw new ControlError(
			`${method} ${path}: unexpected response body`,
			response.status,
			false
		);
	}
}
