/**
 * Keyed token buckets (one per source IP) with bounded memory: idle,
 * fully refilled buckets are dropped, and the map never grows past
 * `maxKeys` (new keys are refused while it is full of active ones).
 */

export interface TokenBucketOptions {
	capacity: number;
	maxKeys?: number;
	refillPerSecond: number;
}

interface Bucket {
	tokens: number;
	updatedAt: number;
}

const DEFAULT_MAX_KEYS = 100_000;
const PRUNE_EVERY_MS = 10_000;

export class KeyedTokenBucket {
	private readonly buckets = new Map<string, Bucket>();
	private readonly capacity: number;
	private readonly maxKeys: number;
	private readonly refillPerMs: number;
	private lastPrune = 0;

	constructor(options: TokenBucketOptions) {
		this.capacity = options.capacity;
		this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
		this.refillPerMs = options.refillPerSecond / 1000;
	}

	get size(): number {
		return this.buckets.size;
	}

	/** Take one token for `key`; false when the bucket is empty. */
	take(key: string, now = Date.now()): boolean {
		if (now - this.lastPrune >= PRUNE_EVERY_MS) {
			this.prune(now);
		}
		let bucket = this.buckets.get(key);
		if (bucket) {
			const elapsed = Math.max(now - bucket.updatedAt, 0);
			bucket.tokens = Math.min(
				this.capacity,
				bucket.tokens + elapsed * this.refillPerMs
			);
			bucket.updatedAt = now;
		} else {
			if (this.buckets.size >= this.maxKeys) {
				return false;
			}
			bucket = { tokens: this.capacity, updatedAt: now };
			this.buckets.set(key, bucket);
		}
		if (bucket.tokens < 1) {
			return false;
		}
		bucket.tokens -= 1;
		return true;
	}

	/** Drop buckets that would be full again by now. */
	prune(now = Date.now()): void {
		this.lastPrune = now;
		for (const [key, bucket] of this.buckets) {
			const refilled =
				bucket.tokens + (now - bucket.updatedAt) * this.refillPerMs;
			if (refilled >= this.capacity) {
				this.buckets.delete(key);
			}
		}
	}
}
