/**
 * v7 L14: byte cap of one server's console scrollback (UTF-8). Long lines
 * from a chatty modded server would otherwise keep up to
 * `CONSOLE_SCROLLBACK_LINES` × the line cap in memory per server.
 */
export const CONSOLE_SCROLLBACK_MAX_BYTES = 1024 * 1024;

function byteLength(line: string): number {
	return Buffer.byteLength(line, "utf8");
}

/**
 * Fixed-capacity FIFO of strings (console scrollback): a circular array
 * with a head index, so `push` costs O(lines pushed) instead of shifting
 * the whole buffer. Optionally capped in UTF-8 bytes as well, evicting the
 * oldest lines first (the newest line is always kept).
 */
export class RingBuffer {
	private readonly items: (string | undefined)[];
	private readonly capacity: number;
	private readonly maxBytes: number;
	/** Index of the oldest item. */
	private head = 0;
	private count = 0;
	private byteCount = 0;

	constructor(capacity: number, maxBytes = Number.POSITIVE_INFINITY) {
		this.capacity = Math.max(1, Math.floor(capacity));
		this.maxBytes = Math.max(1, maxBytes);
		this.items = new Array<string | undefined>(this.capacity);
	}

	get size(): number {
		return this.count;
	}

	/** UTF-8 bytes currently held. */
	get bytes(): number {
		return this.byteCount;
	}

	push(...lines: string[]): void {
		// Only the last `capacity` lines can survive; skip the rest outright.
		const start = Math.max(0, lines.length - this.capacity);
		for (let index = start; index < lines.length; index += 1) {
			this.pushOne(lines[index] as string);
		}
	}

	/** Last `count` items (all when omitted), oldest first. */
	tail(count?: number): string[] {
		const take =
			count === undefined
				? this.count
				: Math.min(this.count, Math.max(0, Math.floor(count)));
		const out = new Array<string>(take);
		const first = this.head + this.count - take;
		for (let offset = 0; offset < take; offset += 1) {
			out[offset] = this.items[(first + offset) % this.capacity] as string;
		}
		return out;
	}

	/** Replace the contents (keeps the last `capacity` lines within the byte cap). */
	replace(lines: string[]): void {
		this.clear();
		this.push(...lines);
	}

	clear(): void {
		this.items.fill(undefined);
		this.head = 0;
		this.count = 0;
		this.byteCount = 0;
	}

	private pushOne(line: string): void {
		if (this.count === this.capacity) {
			this.evictOldest();
		}
		this.items[(this.head + this.count) % this.capacity] = line;
		this.count += 1;
		this.byteCount += byteLength(line);
		while (this.byteCount > this.maxBytes && this.count > 1) {
			this.evictOldest();
		}
	}

	private evictOldest(): void {
		const oldest = this.items[this.head] as string;
		this.items[this.head] = undefined;
		this.byteCount -= byteLength(oldest);
		this.head = (this.head + 1) % this.capacity;
		this.count -= 1;
	}
}
