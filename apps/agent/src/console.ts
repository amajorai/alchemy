import { CONSOLE_SCROLLBACK_LINES } from "@alchemy/shared/protocol";

const FLUSH_INTERVAL_MS = 100;
const MAX_LINES_PER_EVENT = 500;

/**
 * Verdict of a {@link LineCapture} for one console line:
 * - `ignore`: not part of the reply (passes through to the console);
 * - `take`: part of the reply, keep collecting;
 * - `done`: the last line of the reply (taken), the capture resolves.
 */
export type LineVerdict = "ignore" | "take" | "done";

export interface LineCapture {
	/** Classify each new line; `taken` holds the lines taken so far. */
	accept: (line: string, taken: readonly string[]) => LineVerdict;
	/** Taken lines are kept out of the scrollback and the console stream. */
	hide?: boolean;
	/** After the first taken line, resolve once no line was taken for this long. */
	idleMs?: number;
	/** Stop early (e.g. the command could not be sent). */
	signal?: AbortSignal;
	/** Resolve with whatever was taken after this long. */
	timeoutMs: number;
}

interface ActiveCapture {
	capture: LineCapture;
	finish: () => void;
	/** Someone typed a command meanwhile: the reply may be theirs, show it. */
	reveal: boolean;
	taken: string[];
	touch: () => void;
}

/** Console scrollback ring buffer + batched line emitter. */
export class ConsoleBuffer {
	private readonly capacity: number;
	private readonly emit: (lines: string[]) => void;
	private readonly lines: string[] = [];
	private readonly listeners = new Set<(line: string) => void>();
	private readonly pending: string[] = [];
	private readonly captures = new Set<ActiveCapture>();
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		emit: (lines: string[]) => void,
		capacity = CONSOLE_SCROLLBACK_LINES
	) {
		this.emit = emit;
		this.capacity = capacity;
	}

	push(line: string): void {
		if (this.offerToCaptures(line)) {
			return;
		}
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

	/** Returns true when a hiding capture consumed the line. */
	private offerToCaptures(line: string): boolean {
		for (const active of [...this.captures]) {
			let verdict: LineVerdict;
			try {
				verdict = active.capture.accept(line, active.taken);
			} catch {
				verdict = "ignore";
			}
			if (verdict === "ignore") {
				continue;
			}
			active.taken.push(line);
			if (verdict === "done") {
				active.finish();
			} else {
				active.touch();
			}
			// A line belongs to at most one reply.
			return active.capture.hide === true && !active.reveal;
		}
		return false;
	}

	/**
	 * Collect the reply to a console command: register the capture BEFORE
	 * sending the command. Resolves with the taken lines when the reply is
	 * complete (`done`), after `idleMs` without a new reply line, or at
	 * `timeoutMs` (possibly with no lines).
	 */
	waitForLines(capture: LineCapture): Promise<string[]> {
		return new Promise((resolve) => {
			let idleTimer: ReturnType<typeof setTimeout> | null = null;
			const active: ActiveCapture = {
				capture,
				finish: () => {
					clearTimeout(timer);
					if (idleTimer) {
						clearTimeout(idleTimer);
					}
					capture.signal?.removeEventListener("abort", active.finish);
					this.captures.delete(active);
					resolve(active.taken);
				},
				reveal: false,
				taken: [],
				touch: () => {
					if (capture.idleMs === undefined) {
						return;
					}
					if (idleTimer) {
						clearTimeout(idleTimer);
					}
					idleTimer = setTimeout(active.finish, capture.idleMs);
				},
			};
			const timer = setTimeout(active.finish, capture.timeoutMs);
			if (capture.signal?.aborted) {
				active.finish();
				return;
			}
			capture.signal?.addEventListener("abort", active.finish, { once: true });
			this.captures.add(active);
		});
	}

	/**
	 * A user/console command was written to the game: replies captured from
	 * now on are shown even by hiding captures (they may answer that command).
	 */
	noteUserInput(): void {
		for (const active of this.captures) {
			active.reveal = true;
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
