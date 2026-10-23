import { jobLogTail } from "@alchemy/db/dto";
import { JOB_LOG_MAX_BYTES } from "@alchemy/db/models/provision-job.model";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
	`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
	"g"
);
const CARRIAGE_RETURNS = /\r/g;
const BASE64_PADDING = /[=]+$/;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

/** Replacement of every secret occurrence in job output (v3 H7). */
export const REDACTED = "[redacted]";
/** Shorter forms are not redacted (they would match ordinary output). */
const MIN_SECRET_LENGTH = 6;
const TRUNCATED_MARKER = "[… earlier output truncated …]";

/** The forms a secret may appear in: raw, URL-encoded, base64 / base64url. */
export function secretForms(secret: string): string[] {
	const forms = new Set<string>([secret]);
	forms.add(encodeURIComponent(secret));
	const bytes = Buffer.from(secret, "utf8");
	forms.add(bytes.toString("base64"));
	forms.add(bytes.toString("base64").replace(BASE64_PADDING, ""));
	forms.add(bytes.toString("base64url"));
	try {
		// Connection URLs (DATABASE_URL, ALCHEMY_STATE_URL): their password too.
		const url = new URL(secret);
		if (url.password) {
			forms.add(url.password);
			forms.add(decodeURIComponent(url.password));
		}
	} catch {
		// Not a URL.
	}
	return [...forms].filter((form) => form.length >= MIN_SECRET_LENGTH);
}

/** Replaces known secrets (in all their forms) with `[redacted]`. */
export class Redactor {
	private readonly forms: string[];

	constructor(secrets: readonly (string | null | undefined)[]) {
		const forms = new Set<string>();
		for (const secret of secrets) {
			if (secret && secret.length >= MIN_SECRET_LENGTH) {
				for (const form of secretForms(secret)) {
					forms.add(form);
				}
			}
		}
		// Longest first, so a secret containing another is replaced whole.
		this.forms = [...forms].sort((a, b) => b.length - a.length);
	}

	redact(text: string): string {
		let out = text;
		for (const form of this.forms) {
			if (out.includes(form)) {
				out = out.split(form).join(REDACTED);
			}
		}
		return out;
	}
}

export interface JobLogSink {
	/** Persist the full (capped, redacted) log and its tail. */
	persist: (log: string, tail: string) => Promise<void>;
	/** Broadcast newly appended (redacted) text. */
	publish: (append: string) => void;
}

export interface JobLogOptions {
	/** Log of earlier attempts (already redacted). */
	initial?: string;
	/** Persist to Mongo at most this often (v3 H8, default 4 s). */
	persistIntervalMs?: number;
	/** Publish appended text to sockets at most this often (default 500 ms). */
	publishIntervalMs?: number;
	/** Values to redact (agent token, HCLOUD tokens, DATABASE_URL, …). */
	secrets?: readonly (string | null | undefined)[];
}

const DEFAULT_PERSIST_INTERVAL_MS = 4000;
const DEFAULT_PUBLISH_INTERVAL_MS = 500;

/**
 * Job output buffer (v3 H7/H8). Lines are redacted before they are kept,
 * published or persisted; the log is a ring of lines with a running size
 * (oldest lines are dropped beyond JOB_LOG_MAX_BYTES), so appending is
 * O(line). Sockets get new text every `publishIntervalMs`; Mongo gets the
 * whole log at most every `persistIntervalMs` and on `flush()`.
 */
export class JobLog {
	private readonly lines: string[] = [];
	private size = 0;
	private truncated = false;
	private pending = "";
	private dirty = false;
	private publishTimer: ReturnType<typeof setTimeout> | null = null;
	private persistTimer: ReturnType<typeof setTimeout> | null = null;
	private persisting: Promise<void> = Promise.resolve();
	private readonly sink: JobLogSink;
	private readonly redactor: Redactor;
	private readonly persistIntervalMs: number;
	private readonly publishIntervalMs: number;

	constructor(sink: JobLogSink, options: JobLogOptions = {}) {
		this.sink = sink;
		this.redactor = new Redactor(options.secrets ?? []);
		this.persistIntervalMs =
			options.persistIntervalMs ?? DEFAULT_PERSIST_INTERVAL_MS;
		this.publishIntervalMs =
			options.publishIntervalMs ?? DEFAULT_PUBLISH_INTERVAL_MS;
		const initial = options.initial ?? "";
		if (initial) {
			const previous = initial.endsWith("\n") ? initial.slice(0, -1) : initial;
			for (const line of this.redactor.redact(previous).split("\n")) {
				this.push(line);
			}
		}
	}

	/** Redact text with this job's secrets (error messages, status texts). */
	redact(text: string): string {
		return this.redactor.redact(text);
	}

	/** Append one or more lines (a trailing newline is added per line). */
	line(text: string): void {
		const clean = this.redactor.redact(
			stripAnsi(text).replace(CARRIAGE_RETURNS, "")
		);
		for (const l of clean.split("\n")) {
			this.push(l);
		}
		this.pending += `${clean}\n`;
		this.dirty = true;
		this.schedule();
	}

	/** The capped, redacted log. */
	get text(): string {
		if (this.lines.length === 0) {
			return "";
		}
		const body = `${this.lines.join("\n")}\n`;
		return this.truncated ? `${TRUNCATED_MARKER}\n${body}` : body;
	}

	/** Publish pending text and persist the log now (e.g. before a job finishes). */
	async flush(): Promise<void> {
		this.clearTimers();
		this.publishPending();
		await this.persist();
	}

	private push(line: string): void {
		this.lines.push(line);
		this.size += line.length + 1;
		while (this.size > JOB_LOG_MAX_BYTES && this.lines.length > 1) {
			const dropped = this.lines.shift() ?? "";
			this.size -= dropped.length + 1;
			this.truncated = true;
		}
	}

	private publishPending(): void {
		const append = this.pending;
		this.pending = "";
		if (append) {
			try {
				this.sink.publish(append);
			} catch {
				// Sockets are best-effort.
			}
		}
	}

	private persist(): Promise<void> {
		if (!this.dirty) {
			return this.persisting;
		}
		this.dirty = false;
		const snapshot = this.text;
		this.persisting = this.persisting
			.then(() => this.sink.persist(snapshot, jobLogTail(snapshot)))
			.catch(() => undefined);
		return this.persisting;
	}

	private schedule(): void {
		this.publishTimer ??= setTimeout(() => {
			this.publishTimer = null;
			this.publishPending();
		}, this.publishIntervalMs);
		this.persistTimer ??= setTimeout(() => {
			this.persistTimer = null;
			this.persist().catch(() => undefined);
		}, this.persistIntervalMs);
	}

	private clearTimers(): void {
		if (this.publishTimer) {
			clearTimeout(this.publishTimer);
			this.publishTimer = null;
		}
		if (this.persistTimer) {
			clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
	}
}
