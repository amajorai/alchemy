import type {
	RpcErrorCode,
	RpcMethod,
	RpcResult,
} from "@alchemy/shared/protocol";
import { RpcMethods } from "@alchemy/shared/protocol";
import type { z } from "zod";
import { toAgentError } from "./errors";
import { createLogger } from "./log";

const log = createLogger("rpc");

export type ParsedParams<M extends RpcMethod> = z.output<
	(typeof RpcMethods)[M]["params"]
>;

export type RpcHandlers = {
	[M in RpcMethod]: (params: ParsedParams<M>) => Promise<RpcResult<M>>;
};

export type RpcOutcome =
	| { ok: true; result: unknown }
	| { error: { code: RpcErrorCode; message: string }; ok: false };

function isRpcMethod(method: string): method is RpcMethod {
	return Object.hasOwn(RpcMethods, method);
}

/** Validate params against the contract schema, run the handler, map errors to codes. */
export async function dispatchRpc(
	handlers: RpcHandlers,
	method: string,
	params: unknown
): Promise<RpcOutcome> {
	if (!isRpcMethod(method)) {
		return {
			error: { code: "unsupported", message: `Unknown method: ${method}` },
			ok: false,
		};
	}
	const schema = RpcMethods[method].params as z.ZodType;
	const parsed = schema.safeParse(params ?? {});
	if (!parsed.success) {
		const message = parsed.error.issues
			.map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`)
			.join("; ");
		return {
			error: { code: "invalid_params", message: `Invalid params: ${message}` },
			ok: false,
		};
	}
	const handler = handlers[method] as (p: unknown) => Promise<unknown>;
	try {
		const result = await handler(parsed.data);
		return { ok: true, result };
	} catch (error) {
		const agentError = toAgentError(error);
		if (agentError.code === "internal") {
			log.error(`${method} failed`, error);
		} else {
			log.debug(`${method} rejected`, {
				code: agentError.code,
				message: agentError.message,
			});
		}
		return {
			error: { code: agentError.code, message: agentError.message },
			ok: false,
		};
	}
}
