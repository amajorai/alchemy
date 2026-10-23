import { randomBytes } from "node:crypto";

const LINE_BREAK = /[\r\n]/;

/** Random URL-safe identifier. */
export function randomId(bytes = 9): string {
	return randomBytes(bytes).toString("base64url");
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve with the promise value, or `undefined` after `ms`. */
export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number
): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** A FIFO async mutex. */
export class Mutex {
	private tail: Promise<unknown> = Promise.resolve();
	private held = 0;

	get locked(): boolean {
		return this.held > 0;
	}

	run<T>(fn: () => Promise<T>): Promise<T> {
		this.held += 1;
		const result = this.tail.then(fn, fn);
		this.tail = result.then(
			() => undefined,
			() => undefined
		);
		return result.finally(() => {
			this.held -= 1;
		});
	}
}

/**
 * Split a byte stream into lines (handles \n, \r\n and bare \r used by
 * progress bars). Lines longer than `maxLength` are split.
 */
export async function readLines(
	stream: ReadableStream<Uint8Array>,
	onLine: (line: string) => void,
	maxLength = 16_384
): Promise<void> {
	const decoder = new TextDecoder();
	let buffer = "";
	const flush = (final: boolean) => {
		let index = buffer.search(LINE_BREAK);
		while (index !== -1) {
			const line = buffer.slice(0, index);
			let skip = 1;
			if (buffer[index] === "\r" && buffer[index + 1] === "\n") {
				skip = 2;
			} else if (
				buffer[index] === "\r" &&
				index + 1 === buffer.length &&
				!final
			) {
				// Might be the first half of \r\n split across chunks.
				return;
			}
			buffer = buffer.slice(index + skip);
			onLine(line);
			index = buffer.search(LINE_BREAK);
		}
		while (buffer.length > maxLength) {
			onLine(buffer.slice(0, maxLength));
			buffer = buffer.slice(maxLength);
		}
		if (final && buffer.length > 0) {
			onLine(buffer);
			buffer = "";
		}
	};
	try {
		for await (const chunk of stream) {
			buffer += decoder.decode(chunk, { stream: true });
			flush(false);
		}
	} catch {
		// Stream errors (process killed) just end the line stream.
	}
	buffer += decoder.decode();
	flush(true);
}

export interface ExecResult {
	code: number;
	stderr: string;
	stdout: string;
	timedOut: boolean;
}

export interface ExecOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	/** Run as this gid (with `uid`; the agent must be root). */
	gid?: number;
	signal?: AbortSignal;
	/** Kill the process after this many ms (default 10 minutes). */
	timeoutMs?: number;
	/** Run as this uid (with `gid`; the agent must be root). */
	uid?: number;
}

/** Run a command (no shell) and collect its output. Never throws for non-zero exits. */
export async function exec(
	cmd: string[],
	options: ExecOptions = {}
): Promise<ExecResult> {
	const proc = Bun.spawn(cmd, {
		cwd: options.cwd,
		env: options.env,
		gid: options.gid,
		stderr: "pipe",
		stdin: "ignore",
		stdout: "pipe",
		uid: options.uid,
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, options.timeoutMs ?? 600_000);
	const onAbort = () => proc.kill("SIGKILL");
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stderr, stdout, timedOut };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}

/** Last non-empty line of a command's stderr, for error messages. */
export function lastLine(text: string): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.at(-1) ?? "";
}
