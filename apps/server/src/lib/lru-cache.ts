interface Entry<V> {
	expiresAt: number;
	value: V;
}

/** Small in-memory LRU with per-entry TTL (Map insertion order = recency). */
export class LruCache<V> {
	private readonly entries = new Map<string, Entry<V>>();
	private readonly maxEntries: number;
	private readonly now: () => number;

	constructor(maxEntries: number, now: () => number = Date.now) {
		this.maxEntries = maxEntries;
		this.now = now;
	}

	get(key: string): V | undefined {
		const entry = this.entries.get(key);
		if (!entry) {
			return;
		}
		if (entry.expiresAt <= this.now()) {
			this.entries.delete(key);
			return;
		}
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.value;
	}

	set(key: string, value: V, ttlMs: number): void {
		this.entries.delete(key);
		this.entries.set(key, { expiresAt: this.now() + ttlMs, value });
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.entries.delete(oldest);
		}
	}

	get size(): number {
		return this.entries.size;
	}

	delete(key: string): void {
		this.entries.delete(key);
	}

	clear(): void {
		this.entries.clear();
	}
}
