import { connect, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const PORT_POLL_MS = 150;

/** An ephemeral TCP port that was free a moment ago on 127.0.0.1. */
export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

/** True while something accepts TCP connections on 127.0.0.1:`port`. */
export function isListening(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => {
			socket.destroy();
			resolve(false);
		});
	});
}

export async function waitForPort(
	port: number,
	timeoutMs: number
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isListening(port)) {
			return true;
		}
		await sleep(PORT_POLL_MS);
	}
	return false;
}

/**
 * Poll `url` until it answers with a status accepted by `ok` (default 2xx).
 * Returns false at the deadline or as soon as `abort` resolves to true.
 */
export async function waitForHttp(
	url: string,
	timeoutMs: number,
	options: {
		aborted?: () => boolean;
		ok?: (status: number) => boolean;
	} = {}
): Promise<boolean> {
	const ok = options.ok ?? ((status: number) => status >= 200 && status < 300);
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (options.aborted?.()) {
			return false;
		}
		try {
			const response = await fetch(url, {
				redirect: "manual",
				signal: AbortSignal.timeout(30_000),
			});
			await response.body?.cancel();
			if (ok(response.status)) {
				return true;
			}
		} catch {
			// Not up yet.
		}
		await sleep(500);
	}
	return false;
}
