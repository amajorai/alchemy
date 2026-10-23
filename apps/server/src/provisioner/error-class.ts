import type { JobErrorClass } from "@alchemy/shared/api";

const RATE_LIMITED = /\b429\b|rate[ _-]?limit/i;
const CAPACITY =
	/resource_unavailable|resource_limit_exceeded|server type .*(?:unavailable|deprecated)|unavailable in (?:this )?location|placement|quota|capacity|limit (?:reached|exceeded)/i;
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
