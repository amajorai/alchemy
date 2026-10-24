import { WAKE_REQUESTS_PER_MINUTE } from "@alchemy/shared/waker";
import type { AppDeps } from "../types";
import { TokenBucketLimiter } from "./rate-limit";

// Kept out of services.ts: that module loads the env and connects to
// MongoDB at import time, and tests build their limits from here.
const HOUR_SECONDS = 3600;
const AUTH_FAILURES_PER_MINUTE = 10;
/** v4 F5: subdomain availability checks per user and minute. */
const SUBDOMAIN_CHECKS_PER_MINUTE = 30;

/** Per-key token buckets (in-memory; one API instance). */
export function createLimits(): AppDeps["limits"] {
	return {
		// v3 H10: 10 failed authentications per IP and minute, then 429.
		authFailures: new TokenBucketLimiter({
			capacity: AUTH_FAILURES_PER_MINUTE,
			refillPerSecond: AUTH_FAILURES_PER_MINUTE / 60,
		}),
		checkout: new TokenBucketLimiter({
			capacity: 10,
			refillPerSecond: 10 / HOUR_SECONDS,
		}),
		commands: new TokenBucketLimiter({ capacity: 20, refillPerSecond: 2 }),
		files: new TokenBucketLimiter({ capacity: 60, refillPerSecond: 5 }),
		invites: new TokenBucketLimiter({
			capacity: 20,
			refillPerSecond: 20 / HOUR_SECONDS,
		}),
		notificationTests: new TokenBucketLimiter({
			capacity: 5,
			refillPerSecond: 5 / 60,
		}),
		subdomains: new TokenBucketLimiter({
			capacity: SUBDOMAIN_CHECKS_PER_MINUTE,
			refillPerSecond: SUBDOMAIN_CHECKS_PER_MINUTE / 60,
		}),
		// v5 B3/M5: waitlist sign-ups, per client IP.
		waitlist: new TokenBucketLimiter({
			capacity: 10,
			refillPerSecond: 10 / HOUR_SECONDS,
		}),
		wake: new TokenBucketLimiter({
			capacity: WAKE_REQUESTS_PER_MINUTE,
			refillPerSecond: WAKE_REQUESTS_PER_MINUTE / 60,
		}),
	};
}
