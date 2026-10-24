import type { ApiError } from "@alchemy/shared/api";
import type { RpcErrorCode } from "@alchemy/shared/protocol";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";

import { FeatureMissingError, RpcError } from "../tunnel/rpc";

/** An error that renders as a non-2xx `ApiError` body. */
export class ApiHttpError extends Error {
	readonly code: string;
	readonly details: unknown;
	readonly status: ContentfulStatusCode;

	constructor(
		status: ContentfulStatusCode,
		code: string,
		message: string,
		details?: unknown
	) {
		super(message);
		this.name = "ApiHttpError";
		this.status = status;
		this.code = code;
		this.details = details;
	}
}

export const badRequest = (message: string, details?: unknown) =>
	new ApiHttpError(400, "bad_request", message, details);
export const unauthorized = (message = "Sign in required") =>
	new ApiHttpError(401, "unauthorized", message);
export const paymentRequired = (message: string) =>
	new ApiHttpError(402, "payment_required", message);
export const forbidden = (message: string) =>
	new ApiHttpError(403, "forbidden", message);
export const notFound = (message = "Not found") =>
	new ApiHttpError(404, "not_found", message);
export const conflict = (message: string, code = "conflict") =>
	new ApiHttpError(409, code, message);
export const tooManyRequests = (retryAfterSeconds: number) =>
	new ApiHttpError(
		429,
		"rate_limited",
		`Too many requests, retry in ${retryAfterSeconds}s`,
		{
			retryAfterSeconds,
		}
	);
/** 409 when the connected agent predates a feature (redeploy updates it). */
export const agentOutdated = (feature: string) =>
	new ApiHttpError(
		409,
		"agent_outdated",
		"Redeploy the server to update its agent",
		{ feature }
	);
export const serviceUnavailable = (message: string, code = "unavailable") =>
	new ApiHttpError(503, code, message);

const RPC_STATUS: Record<RpcErrorCode, ContentfulStatusCode> = {
	agent_offline: 503,
	already_exists: 409,
	busy: 409,
	disk_full: 507,
	internal: 502,
	invalid_params: 400,
	invalid_path: 400,
	not_found: 404,
	not_running: 409,
	timeout: 504,
	too_large: 413,
	unsupported: 400,
};

export function rpcErrorToHttp(error: RpcError): ApiHttpError {
	const message =
		error.code === "agent_offline"
			? "The game server agent is offline. Start or wake the server and try again."
			: error.message;
	return new ApiHttpError(RPC_STATUS[error.code] ?? 502, error.code, message);
}

export function errorBody(
	code: string,
	message: string,
	details?: unknown
): ApiError {
	return details === undefined
		? { error: { code, message } }
		: { error: { code, details, message } };
}

/** Normalize anything thrown in a handler. Unknown errors become a generic 500. */
export function toApiHttpError(error: unknown): ApiHttpError {
	if (error instanceof ApiHttpError) {
		return error;
	}
	if (error instanceof RpcError) {
		return rpcErrorToHttp(error);
	}
	if (error instanceof FeatureMissingError) {
		return agentOutdated(error.feature);
	}
	if (error instanceof ZodError) {
		return badRequest(
			"Invalid request",
			error.issues.map((i) => ({ message: i.message, path: i.path.join(".") }))
		);
	}
	return new ApiHttpError(500, "internal", "Internal server error");
}
