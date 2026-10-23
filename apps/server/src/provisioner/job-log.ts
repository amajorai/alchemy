import { capJobLog } from "@alchemy/db/models/provision-job.model";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
	`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
	"g"
);
const CARRIAGE_RETURNS = /\r/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

export interface JobLogSink {
	/** Persist the full (capped) log. */
	persist: (log: string) => Promise<void>;
	/** Broadcast newly appended text. */
	publish: (append: string) => void;
}

/** Buffers job output and flushes it to Mongo + panel sockets at most every `intervalMs`. */
export class JobLog {
	private log: string;
	private pending = "";
	private timer: ReturnType<typeof setTimeout> | null = null;
	private flushing: Promise<void> = Promise.resolve();
	private readonly sink: JobLogSink;
	private readonly intervalMs: number;
	private readonly tailLines: string[] = [];

	constructor(sink: JobLogSink, initial = "", intervalMs = 500) {
		this.sink = sink;
		this.log = initial;
		this.intervalMs = intervalMs;
	}

	/** Append one or more lines (a trailing newline is added per line). */
	line(text: string): void {
		const clean = stripAnsi(text).replace(CARRIAGE_RETURNS, "");
		for (const l of clean.split("\n")) {
			this.tailLines.push(l);
		}
		if (this.tailLines.length > 60) {
			this.tailLines.splice(0, this.tailLines.length - 60);
		}
		const chunk = `${clean}\n`;
		this.log = capJobLog(this.log + chunk);
		this.pending += chunk;
		this.schedule();
	}

	/** Last non-empty lines, for error messages. */
	tail(count = 20): string {
		return this.tailLines
			.filter((l) => l.trim() !== "")
			.slice(-count)
			.join("\n");
	}

	get text(): string {
		return this.log;
	}

	async flush(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		const append = this.pending;
		this.pending = "";
		const snapshot = this.log;
		this.flushing = this.flushing
			.then(async () => {
				if (append) {
					this.sink.publish(append);
				}
				await this.sink.persist(snapshot);
			})
			.catch(() => undefined);
		await this.flushing;
	}

	private schedule(): void {
		if (!this.timer) {
			this.timer = setTimeout(() => {
				this.timer = null;
				this.flush().catch(() => undefined);
			}, this.intervalMs);
		}
	}
}
