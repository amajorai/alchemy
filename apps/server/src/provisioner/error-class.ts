import type { JobErrorClass } from "@alchemy/shared/api";
import { HOST_KEY_MISMATCH_CODE } from "@alchemy/shared/fleet";

const RATE_LIMITED = /\b429\b|rate[ _-]?limit/i;
const CAPACITY =
	/resource_unavailable|PreconditionFailed|resource_limit_exceeded|server type .*(?:unavailable|deprecated)|unavailable in (?:this )?location|placement|quota|capacity|limit (?:reached|exceeded)/i;
const TIMEOUT =
	/timed out|timeout|never connected|did not (?:connect|come online)/i;
const CANCELED = /\b(?:aborted|canceled|cancelled|interrupted)\b/i;
const PROVIDER =
	/hetzner|hcloud|api error|\b5\d\d\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network/i;

/**
 * Coarse cause of a failed job (v3 H7), shown to every member while the
 * raw (redacted) error and log stay `settings`-only.
 */
export function classifyJobError(message: string): JobErrorClass {
	// v7 L5: a pinned host key mismatch is ours to investigate, never a provider issue.
	if (message.includes(HOST_KEY_MISMATCH_CODE)) {
		return "internal";
	}
	if (RATE_LIMITED.test(message)) {
		return "provider_rate_limited";
	}
	if (CAPACITY.test(message)) {
		return "provider_capacity";
	}
	if (TIMEOUT.test(message)) {
		return "timeout";
	}
	if (CANCELED.test(message)) {
		return "canceled";
	}
	if (PROVIDER.test(message)) {
		return "provider_error";
	}
	return "internal";
}

/** v5 B3: an account limit was hit; retrying does not free it. */
const ACCOUNT_LIMIT =
	/resource_limit_exceeded|limit (?:reached|exceeded)|quota/i;
/** v5 B3: Hetzner has no stock of the server type in the location. */
const NO_STOCK =
	/resource_unavailable|server type .*(?:unavailable|deprecated)|unavailable in (?:this )?location|placement|PreconditionFailed/i;

/** Whether a failure is a hit Hetzner account limit (never retried). */
export function isAccountLimitError(message: string): boolean {
	return ACCOUNT_LIMIT.test(message);
}

/** Whether a failure means the server type is out of stock in the location. */
export function isNoStockError(message: string): boolean {
	return !isAccountLimitError(message) && NO_STOCK.test(message);
}
