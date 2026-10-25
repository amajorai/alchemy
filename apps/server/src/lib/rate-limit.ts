interface Bucket {
	tokens: number;
	updatedAt: number;
}

export interface TokenBucketOptions {
	/** Burst size. */
	capacity: number;
	now?: () => number;
	/** Tokens added per second. */
	refillPerSecond: number;
}

/** Buckets kept before a prune (exported for the prune test). */
export const MAX_KEYS = 50_000;

/** In-memory token bucket keyed by an arbitrary string (user id). */
export class TokenBucketLimiter {
	private readonly buckets = new Map<string, Bucket>();
	private readonly capacity: number;
	private readonly refill: number;
	private readonly now: () => number;

	constructor(options: TokenBucketOptions) {
		this.capacity = options.capacity;
		this.refill = options.refillPerSecond;
		this.now = options.now ?? Date.now;
	}

	/** Buckets held (tests; bounded by MAX_KEYS). */
	get size(): number {
		return this.buckets.size;
	}

	/** Try to take `cost` tokens; returns the seconds to wait (0 when allowed). */
	take(key: string, cost = 1): number {
		const now = this.now();
		const bucket = this.buckets.get(key) ?? {
			tokens: this.capacity,
			updatedAt: now,
		};
		const elapsed = Math.max(0, now - bucket.updatedAt) / 1000;
		bucket.tokens = Math.min(
			this.capacity,
			bucket.tokens + elapsed * this.refill
		);
		bucket.updatedAt = now;
		if (bucket.tokens >= cost) {
			bucket.tokens -= cost;
			this.store(key, bucket);
			return 0;
		}
		this.store(key, bucket);
		return Math.ceil((cost - bucket.tokens) / this.refill);
	}

	/**
	 * Seconds until `cost` tokens are available, without taking any (0 when
	 * a `take` would succeed now).
	 */
	peek(key: string, cost = 1): number {
		const bucket = this.buckets.get(key);
		if (!bucket) {
			return 0;
		}
		const elapsed = Math.max(0, this.now() - bucket.updatedAt) / 1000;
		const tokens = Math.min(
			this.capacity,
			bucket.tokens + elapsed * this.refill
		);
		return tokens >= cost ? 0 : Math.ceil((cost - tokens) / this.refill);
	}

	private store(key: string, bucket: Bucket): void {
		if (!this.buckets.has(key) && this.buckets.size >= MAX_KEYS) {
			this.prune();
		}
		this.buckets.set(key, bucket);
	}

	/** Drop buckets that have fully refilled (they are equivalent to absent ones). */
	private prune(): void {
		const now = this.now();
		for (const [key, bucket] of this.buckets) {
			const tokens =
				bucket.tokens + ((now - bucket.updatedAt) / 1000) * this.refill;
			if (tokens >= this.capacity) {
				this.buckets.delete(key);
			}
		}
		if (this.buckets.size >= MAX_KEYS) {
			this.buckets.clear();
		}
	}
}
