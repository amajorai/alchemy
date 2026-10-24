import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AgentError } from "./errors";
import { createLogger } from "./log";
import { isBlockedAddress } from "./pull";

/**
 * Offsite backup transfers (v4 F2): PUT byte ranges of a local archive to
 * presigned S3 UploadPart URLs, and GET a presigned object into a local
 * file. Both run in a short-lived child process under `nice`/`ionice` (when
 * available), so a multi-GiB transfer never competes with the game for CPU
 * or disk bandwidth and never blocks the agent's event loop (tunnel,
 * console). The child is the agent's own runtime (`process.execPath -e`).
 */

const log = createLogger("transfer");

/** Attempts per part (1 + retries). */
export const UPLOAD_PART_ATTEMPTS = 3;
/** First retry delay; doubles per attempt. */
export const UPLOAD_RETRY_BASE_MS = 2000;
/** A part (64 MiB+) must finish within this. */
export const UPLOAD_PART_TIMEOUT_MS = 30 * 60_000;
/** Fetch aborts when no bytes arrive for this long. */
export const FETCH_IDLE_TIMEOUT_MS = 60_000;
/** Whole transfer cap (the RPC caller uses its own, longer timeout). */
const TRANSFER_TIMEOUT_MS = 6 * 60 * 60_000;

export interface UploadPartJob {
	end: number;
	partNumber: number;
	start: number;
	url: string;
}

export interface UploadJob {
	attempts: number;
	backoffMs: number;
	concurrency: number;
	kind: "upload";
	parts: UploadPartJob[];
	partTimeoutMs: number;
	path: string;
}

export interface FetchJob {
	idleTimeoutMs: number;
	kind: "fetch";
	maxBytes: number;
	/** Created exclusively (0600). */
	path: string;
	url: string;
}

export type TransferJob = UploadJob | FetchJob;

export interface UploadOutcome {
	parts: { etag: string; partNumber: number }[];
}

export interface FetchOutcome {
	sha256: string;
	sizeBytes: number;
}

/** Helpers shared by the worker functions (serialized into the child). */
interface WorkerKit {
	describe: (response: Response) => Promise<string>;
	fail: (code: string, message: string) => Error;
	sleep: (ms: number) => Promise<void>;
}

/**
 * The child's helpers. Every worker function is serialized with
 * `Function.prototype.toString`, so each must stay self-contained
 * (globals and parameters only).
 */
function workerKit(): WorkerKit {
	// biome-ignore lint/performance/useTopLevelRegex: serialized into the child, must be self-contained
	const s3Code = /<Code>([^<]{1,100})<\/Code>/;
	return {
		describe: async (response) => {
			const text = await response.text().catch(() => "");
			const code = s3Code.exec(text)?.[1];
			return `HTTP ${response.status}${code ? ` ${code}` : ""}`;
		},
		fail: (code, message) =>
			Object.assign(new Error(message), { code: `agent:${code}` }),
		sleep: (ms) =>
			new Promise((resolve) => {
				setTimeout(resolve, ms);
			}),
	};
}

/** PUT one part; failures carry `retryable`. */
async function putPartOnce(
	kit: WorkerKit,
	file: Blob,
	part: UploadPartJob,
	timeoutMs: number
): Promise<string> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		// A Blob slice body is sent with Content-Length, never chunked.
		const response = await fetch(part.url, {
			body: file.slice(part.start, part.end),
			headers: { "content-length": String(part.end - part.start) },
			method: "PUT",
			redirect: "manual",
			signal: controller.signal,
		});
		if (response.status >= 200 && response.status < 300) {
			await response.arrayBuffer().catch(() => undefined);
			const etag = response.headers.get("etag");
			if (!etag) {
				throw new Error(`part ${part.partNumber}: no ETag in the response`);
			}
			return etag;
		}
		const retryable =
			response.status >= 500 ||
			response.status === 408 ||
			response.status === 429;
		throw Object.assign(
			new Error(`part ${part.partNumber}: ${await kit.describe(response)}`),
			{ retryable }
		);
	} finally {
		clearTimeout(timer);
	}
}

async function uploadWorker(
	kit: WorkerKit,
	putOnce: typeof putPartOnce,
	job: UploadJob
): Promise<UploadOutcome> {
	const file = Bun.file(job.path);
	const results: { etag: string; partNumber: number }[] = [];
	let next = 0;
	let failure: Error | null = null;
	const putPart = async (part: UploadPartJob): Promise<string> => {
		let lastError: unknown = null;
		for (let attempt = 0; attempt < job.attempts && !failure; attempt += 1) {
			if (attempt > 0) {
				await kit.sleep(job.backoffMs * 2 ** (attempt - 1));
			}
			try {
				return await putOnce(kit, file, part, job.partTimeoutMs);
			} catch (error) {
				lastError = error;
				if ((error as { retryable?: boolean }).retryable === false) {
					break;
				}
			}
		}
		throw lastError instanceof Error
			? lastError
			: new Error(`part ${part.partNumber} failed`);
	};
	const lane = async () => {
		while (!failure && next < job.parts.length) {
			const part = job.parts[next] as UploadPartJob;
			next += 1;
			try {
				results.push({
					etag: await putPart(part),
					partNumber: part.partNumber,
				});
			} catch (error) {
				failure ??= error instanceof Error ? error : new Error(String(error));
			}
		}
	};
	const lanes = Math.max(1, Math.min(job.concurrency, job.parts.length));
	await Promise.all(Array.from({ length: lanes }, lane));
	if (failure) {
		throw failure;
	}
	results.sort((a, b) => a.partNumber - b.partNumber);
	return { parts: results };
}

async function fetchWorker(
	kit: WorkerKit,
	fs: typeof import("node:fs/promises"),
	job: FetchJob
): Promise<FetchOutcome> {
	const controller = new AbortController();
	let idle = setTimeout(() => controller.abort(), job.idleTimeoutMs);
	const bump = () => {
		clearTimeout(idle);
		idle = setTimeout(() => controller.abort(), job.idleTimeoutMs);
	};
	const tooLarge = () =>
		kit.fail("invalid_params", "The remote archive is larger than expected");
	const handle = await fs.open(job.path, "wx", 0o600);
	try {
		const response = await fetch(job.url, {
			redirect: "manual",
			signal: controller.signal,
		});
		if (response.status !== 200) {
			throw new Error(`Download failed: ${await kit.describe(response)}`);
		}
		if (Number(response.headers.get("content-length") ?? "-1") > job.maxBytes) {
			await response.body?.cancel();
			throw tooLarge();
		}
		const hasher = new Bun.CryptoHasher("sha256");
		let total = 0;
		for await (const chunk of response.body ?? []) {
			bump();
			total += chunk.byteLength;
			if (total > job.maxBytes) {
				throw tooLarge();
			}
			hasher.update(chunk);
			let written = 0;
			while (written < chunk.byteLength) {
				const { bytesWritten } = await handle.write(
					chunk,
					written,
					chunk.byteLength - written
				);
				written += bytesWritten;
			}
		}
		await handle.sync();
		return { sha256: hasher.digest("hex"), sizeBytes: total };
	} catch (error) {
		throw controller.signal.aborted
			? kit.fail("timeout", "The download stalled")
			: error;
	} finally {
		clearTimeout(idle);
		await handle.close();
	}
}

const WORKER_SCRIPT = `const fs = require("node:fs/promises");
const workerKit = ${workerKit.toString()};
const putPartOnce = ${putPartOnce.toString()};
const uploadWorker = ${uploadWorker.toString()};
const fetchWorker = ${fetchWorker.toString()};
Bun.stdin.text().then(async (text) => {
	let out;
	try {
		const job = JSON.parse(text);
		const kit = workerKit();
		const result =
			job.kind === "upload"
				? await uploadWorker(kit, putPartOnce, job)
				: await fetchWorker(kit, fs, job);
		out = { result };
	} catch (error) {
		out = {
			error: {
				code: error && typeof error.code === "string" ? error.code : null,
				message: String((error && error.message) || error),
			},
		};
	}
	process.stdout.write(JSON.stringify(out));
});
`;

/** `nice`/`ionice` prefix for background I/O (empty when unavailable). */
export function lowPriorityPrefix(
	which: (bin: string) => string | null = Bun.which
): string[] {
	const prefix: string[] = [];
	const nice = which("nice");
	if (nice) {
		prefix.push(nice, "-n", "10");
	}
	const ionice = which("ionice");
	if (ionice) {
		// Best-effort class, lowest priority (idle class could starve forever).
		prefix.push(ionice, "-c", "2", "-n", "7");
	}
	return prefix;
}

const AGENT_CODE = /^agent:([a-z_]+)$/;

/** Run a transfer job in the low-priority child. */
export async function runTransfer(job: UploadJob): Promise<UploadOutcome>;
export async function runTransfer(job: FetchJob): Promise<FetchOutcome>;
export async function runTransfer(
	job: TransferJob
): Promise<UploadOutcome | FetchOutcome> {
	const proc = Bun.spawn(
		[...lowPriorityPrefix(), process.execPath, "-e", WORKER_SCRIPT],
		{
			cwd: "/",
			env: {
				PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin",
				// Honor a system CA bundle / proxy configuration, if any.
				...(process.env.SSL_CERT_FILE
					? { SSL_CERT_FILE: process.env.SSL_CERT_FILE }
					: {}),
				...(process.env.HTTPS_PROXY
					? { HTTPS_PROXY: process.env.HTTPS_PROXY }
					: {}),
				...(process.env.NODE_EXTRA_CA_CERTS
					? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS }
					: {}),
			},
			stderr: "pipe",
			stdin: new TextEncoder().encode(JSON.stringify(job)),
			stdout: "pipe",
		}
	);
	const timer = setTimeout(() => proc.kill("SIGKILL"), TRANSFER_TIMEOUT_MS);
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		let parsed: {
			error?: { code: string | null; message: string };
			result?: UploadOutcome | FetchOutcome;
		};
		try {
			parsed = JSON.parse(stdout);
		} catch {
			throw new AgentError(
				"internal",
				`Transfer helper failed (exit ${code}): ${stderr.trim().slice(-500)}`
			);
		}
		if (parsed.error) {
			const agentCode = AGENT_CODE.exec(parsed.error.code ?? "")?.[1];
			if (agentCode === "invalid_params" || agentCode === "timeout") {
				throw new AgentError(agentCode, parsed.error.message);
			}
			throw new AgentError("internal", parsed.error.message);
		}
		if (!parsed.result) {
			throw new AgentError("internal", "Transfer helper returned nothing");
		}
		return parsed.result;
	} finally {
		clearTimeout(timer);
	}
}

const LOCAL_HOSTS = new Set(["localhost"]);

/**
 * Presigned URLs must be https. Plain http is accepted only with
 * `allowInsecure` (`AGENT_ALLOW_INSECURE_BACKUP_URLS=1`, dev/MinIO) and only
 * to a loopback or private host, so a misconfigured control plane can never
 * make a production agent send archives in clear text over the internet.
 */
export async function assertTransferUrl(
	raw: string,
	allowInsecure: boolean
): Promise<URL> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch (error) {
		throw new AgentError("invalid_params", "Invalid transfer URL", {
			cause: error,
		});
	}
	if (url.username || url.password) {
		throw new AgentError(
			"invalid_params",
			"Transfer URLs must not carry credentials"
		);
	}
	if (url.protocol === "https:") {
		return url;
	}
	if (url.protocol !== "http:" || !allowInsecure) {
		throw new AgentError("invalid_params", "Transfer URLs must use https");
	}
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (LOCAL_HOSTS.has(host) || host.endsWith(".localhost")) {
		return url;
	}
	let addresses: string[];
	if (isIP(host)) {
		addresses = [host];
	} else {
		try {
			addresses = (await lookup(host, { all: true, verbatim: true })).map(
				(entry) => entry.address
			);
		} catch (error) {
			throw new AgentError("invalid_params", `Could not resolve ${host}`, {
				cause: error,
			});
		}
	}
	if (addresses.length === 0 || !addresses.every(isBlockedAddress)) {
		throw new AgentError(
			"invalid_params",
			"Plain http transfer URLs are only allowed to private hosts"
		);
	}
	log.debug("allowing an insecure transfer URL", { host });
	return url;
}
