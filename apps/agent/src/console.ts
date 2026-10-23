import { CONSOLE_SCROLLBACK_LINES } from "@alchemy/shared/protocol";

const FLUSH_INTERVAL_MS = 100;
const MAX_LINES_PER_EVENT = 500;

/** Console scrollback ring buffer + batched line emitter. */
export class ConsoleBuffer {
	private readonly capacity: number;
	private readonly emit: (lines: string[]) => void;
	private readonly lines: string[] = [];
	private readonly listeners = new Set<(line: string) => void>();
	private readonly pending: string[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		emit: (lines: string[]) => void,
		capacity = CONSOLE_SCROLLBACK_LINES
	) {
		this.emit = emit;
		this.capacity = capacity;
	}

	push(line: string): void {
		this.lines.push(line);
		if (this.lines.length > this.capacity) {
			this.lines.splice(0, this.lines.length - this.capacity);
		}
		this.pending.push(line);
		for (const listener of this.listeners) {
			try {
				listener(line);
			} catch {
				// Listener errors must not break the console.
			}
		}
		if (this.pending.length >= MAX_LINES_PER_EVENT) {
			this.flush();
		} else if (!this.timer) {
			this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
		}
	}

	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		while (this.pending.length > 0) {
			this.emit(this.pending.splice(0, MAX_LINES_PER_EVENT));
		}
	}

	history(count: number): string[] {
		return this.lines.slice(-count);
	}

	/** Subscribe to every line; returns an unsubscribe function. */
	onLine(listener: (line: string) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Resolve true when a line matching `pattern` is seen within `timeoutMs`. */
	waitFor(pattern: RegExp, timeoutMs: number): Promise<boolean> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				off();
				resolve(false);
			}, timeoutMs);
			const off = this.onLine((line) => {
				if (pattern.test(line)) {
					clearTimeout(timer);
					off();
					resolve(true);
				}
			});
		});
	}
}
