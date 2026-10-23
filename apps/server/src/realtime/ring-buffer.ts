/** Fixed-capacity FIFO of strings (console scrollback). */
export class RingBuffer {
	private readonly items: string[] = [];
	private readonly capacity: number;

	constructor(capacity: number) {
		this.capacity = Math.max(1, capacity);
	}

	get size(): number {
		return this.items.length;
	}

	push(...lines: string[]): void {
		this.items.push(...lines);
		const overflow = this.items.length - this.capacity;
		if (overflow > 0) {
			this.items.splice(0, overflow);
		}
	}

	/** Last `count` items (all when omitted), oldest first. */
	tail(count?: number): string[] {
		if (count === undefined || count >= this.items.length) {
			return [...this.items];
		}
		return this.items.slice(this.items.length - Math.max(0, count));
	}

	replace(lines: string[]): void {
		this.items.length = 0;
		this.push(...lines);
	}
}
