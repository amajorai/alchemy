import type { RpcErrorCode } from "@alchemy/shared/protocol";

/** An error carrying a typed RPC error code that is reported to the control plane. */
export class AgentError extends Error {
	readonly code: RpcErrorCode;

	constructor(
		code: RpcErrorCode,
		message: string,
		options?: { cause?: unknown }
	) {
		super(message, options);
		this.name = "AgentError";
		this.code = code;
	}
}

const ERRNO_CODES: Record<string, RpcErrorCode> = {
	EACCES: "invalid_path",
	EEXIST: "already_exists",
	EFBIG: "too_large",
	EINVAL: "invalid_path",
	EISDIR: "invalid_path",
	ELOOP: "invalid_path",
	ENAMETOOLONG: "invalid_path",
	ENOENT: "not_found",
	ENOSPC: "too_large",
	ENOTDIR: "invalid_path",
	ENOTEMPTY: "already_exists",
	EPERM: "invalid_path",
	EXDEV: "unsupported",
};

const ERRNO_MESSAGES: Record<string, string> = {
	EACCES: "Permission denied",
	EEXIST: "Path already exists",
	EISDIR: "Path is a directory",
	ELOOP: "Too many symbolic links",
	ENOENT: "File or directory not found",
	ENOSPC: "No space left on disk",
	ENOTDIR: "Path is not a directory",
	ENOTEMPTY: "Directory is not empty",
	EPERM: "Operation not permitted",
};

/** Normalize anything thrown into an AgentError (maps Node errno codes). */
export function toAgentError(error: unknown): AgentError {
	if (error instanceof AgentError) {
		return error;
	}
	if (error && typeof error === "object" && "code" in error) {
		const errno = String((error as { code: unknown }).code);
		const mapped = ERRNO_CODES[errno];
		if (mapped) {
			return new AgentError(mapped, ERRNO_MESSAGES[errno] ?? errno);
		}
	}
	const message = error instanceof Error ? error.message : String(error);
	return new AgentError("internal", message || "Internal error");
}

/** True if the error is a Node errno error with the given code. */
export function isErrno(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code: unknown }).code === code
	);
}
