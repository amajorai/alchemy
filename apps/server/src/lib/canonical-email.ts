/** Domains whose addresses ignore dots in the local part (Gmail). */
const DOT_FOLDING_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
const DOTS = /\./g;

/**
 * One canonical form per inbox (v4 F10, trial abuse): lower-cased and
 * trimmed, the `+tag` dropped, and for Gmail the dots folded and
 * googlemail.com mapped to gmail.com. Addresses without an `@` are only
 * lower-cased and trimmed.
 */
export function canonicalEmail(email: string): string {
	const normalized = email.trim().toLowerCase();
	const at = normalized.lastIndexOf("@");
	if (at <= 0 || at === normalized.length - 1) {
		return normalized;
	}
	let local = normalized.slice(0, at);
	let domain = normalized.slice(at + 1);
	const plus = local.indexOf("+");
	if (plus >= 0) {
		local = local.slice(0, plus);
	}
	if (DOT_FOLDING_DOMAINS.has(domain)) {
		local = local.replace(DOTS, "");
		domain = "gmail.com";
	}
	return `${local || normalized.slice(0, at)}@${domain}`;
}
