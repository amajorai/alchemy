import type { Context } from "hono";

/** The part of Bun's `Server` (passed to `fetch` as Hono's `c.env`) we use. */
interface BunServerLike {
	timeout?: (request: Request, seconds: number) => void;
}

/** Slack on top of the RPC timeout so the RPC's own error reaches the client. */
const SLACK_SECONDS = 30;

/**
 * Raise Bun's per-request idle timeout (server-wide `idleTimeout`, 120s) for a
 * route that waits silently on a long agent RPC, so the connection is not
 * dropped while the operation keeps running on the VM. No-op outside Bun.
 */
export function extendRequestTimeout(c: Context, rpcTimeoutMs: number): void {
	const server = c.env as BunServerLike | undefined;
	if (typeof server?.timeout !== "function") {
		return;
	}
	try {
		server.timeout(c.req.raw, Math.ceil(rpcTimeoutMs / 1000) + SLACK_SECONDS);
	} catch {
		// Older Bun or a non-Bun runtime: keep the default timeout.
	}
}
