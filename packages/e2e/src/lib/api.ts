import { randomBytes } from "node:crypto";

import {
	CLIENT_CAPABILITIES_HEADER,
	formatClientCapabilities,
	type GameServerDto,
	GameServerDtoSchema,
} from "@alchemy/shared/api";
import type { APIRequestContext, APIResponse } from "@playwright/test";

import { API_URL, WEB_URL } from "../stack/config";

export interface ApiResponse<T = unknown> {
	json: T;
	status: number;
}

type Method = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";

/**
 * JSON client for the e2e API over a Playwright request context. Use the
 * browser context's `request` so the session cookie is shared with pages.
 * Requests carry the web app's Origin (Better Auth's CSRF check) and the
 * current client capabilities, like the web app does.
 */
export class Api {
	readonly request: APIRequestContext;
	/**
	 * This client's own address (X-Forwarded-For, as the production proxy
	 * sends): Better Auth rate-limits per IP, and parallel specs must look
	 * like different users rather than one client on 127.0.0.1.
	 */
	readonly clientIp: string;

	constructor(request: APIRequestContext) {
		this.request = request;
		const [a = 0, b = 0] = randomBytes(2);
		this.clientIp = `198.18.${a}.${b}`;
	}

	async call<T = unknown>(
		method: Method,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {}
	): Promise<ApiResponse<T>> {
		const response = await this.request.fetch(`${API_URL}${path}`, {
			data: body === undefined ? undefined : body,
			failOnStatusCode: false,
			headers: {
				[CLIENT_CAPABILITIES_HEADER]: formatClientCapabilities(),
				Origin: WEB_URL,
				"X-Forwarded-For": this.clientIp,
				...headers,
			},
			maxRedirects: 0,
			method,
		});
		const text = await response.text();
		let json: unknown = null;
		if (text) {
			try {
				json = JSON.parse(text);
			} catch {
				json = text;
			}
		}
		return { json: json as T, status: response.status() };
	}

	/**
	 * GET with the same headers as `call`, returning the raw response (for
	 * non-JSON bodies such as CSV downloads, and for response headers).
	 */
	raw(path: string): Promise<APIResponse> {
		return this.request.fetch(`${API_URL}${path}`, {
			failOnStatusCode: false,
			headers: {
				[CLIENT_CAPABILITIES_HEADER]: formatClientCapabilities(),
				Origin: WEB_URL,
				"X-Forwarded-For": this.clientIp,
			},
			maxRedirects: 0,
			method: "GET",
		});
	}

	get<T = unknown>(path: string): Promise<ApiResponse<T>> {
		return this.call<T>("GET", path);
	}

	post<T = unknown>(path: string, body: unknown = {}): Promise<ApiResponse<T>> {
		return this.call<T>("POST", path, body);
	}

	patch<T = unknown>(path: string, body: unknown): Promise<ApiResponse<T>> {
		return this.call<T>("PATCH", path, body);
	}

	put<T = unknown>(path: string, body: unknown): Promise<ApiResponse<T>> {
		return this.call<T>("PUT", path, body);
	}

	delete<T = unknown>(path: string): Promise<ApiResponse<T>> {
		return this.call<T>("DELETE", path);
	}

	/** Like `call`, but throws unless the status is 2xx. */
	async ok<T = unknown>(
		method: Method,
		path: string,
		body?: unknown
	): Promise<T> {
		const response = await this.call<T>(method, path, body);
		if (response.status < 200 || response.status >= 300) {
			throw new Error(
				`${method} ${path} answered ${response.status}: ${JSON.stringify(response.json).slice(0, 500)}`
			);
		}
		return response.json;
	}

	/** GET /api/servers/:id parsed against the shared DTO schema; null once gone. */
	async server(id: string): Promise<GameServerDto | null> {
		const response = await this.get(`/api/servers/${id}`);
		if (response.status === 404) {
			return null;
		}
		if (response.status !== 200) {
			throw new Error(
				`GET /api/servers/${id} answered ${response.status}: ${JSON.stringify(response.json).slice(0, 300)}`
			);
		}
		return GameServerDtoSchema.parse(response.json);
	}
}
