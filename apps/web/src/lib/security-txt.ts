/**
 * `/.well-known/security.txt` (RFC 9116, v6 OPS-2). Pure so the route
 * handler and its tests share it.
 */

export const SECURITY_TXT_PATH = "/.well-known/security.txt";

/** RFC 9116 §2.5.5: expire within a year; computed per request, so never stale. */
const EXPIRY_DAYS = 365;
const DAY_MS = 86_400_000;
const MAILTO_PREFIX = /^mailto:/i;
const SIMPLE_EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

export interface SecurityContactEnv {
	SECURITY_CONTACT_EMAIL?: string;
	SUPPORT_EMAIL?: string;
}

function cleanEmail(value: string | null | undefined): string | null {
	const email = value?.trim().replace(MAILTO_PREFIX, "");
	return email && SIMPLE_EMAIL.test(email) ? email : null;
}

/**
 * The address for `Contact:`: SECURITY_CONTACT_EMAIL, else SUPPORT_EMAIL,
 * else the support address the API publishes in its catalog. Null when
 * none is a valid address (the route then answers 404: a security.txt
 * without a contact is invalid).
 */
export function securityContactEmail(
	env: SecurityContactEnv,
	catalogSupportEmail?: string | null
): string | null {
	return (
		cleanEmail(env.SECURITY_CONTACT_EMAIL) ??
		cleanEmail(env.SUPPORT_EMAIL) ??
		cleanEmail(catalogSupportEmail)
	);
}

/** `Expires:` one year from `now`, at second precision (RFC 3339). */
export function securityTxtExpires(now: Date): string {
	const expires = new Date(now.getTime() + EXPIRY_DAYS * DAY_MS);
	expires.setUTCMilliseconds(0);
	return expires.toISOString().replace(".000Z", "Z");
}

export function securityTxt(options: {
	/** Absolute URL of this file when the site URL is known. */
	canonicalUrl?: string | null;
	contactEmail: string;
	now: Date;
	/** The docs security page (disclosure policy). */
	policyUrl?: string | null;
}): string {
	const lines = [
		`Contact: mailto:${options.contactEmail}`,
		`Expires: ${securityTxtExpires(options.now)}`,
	];
	if (options.policyUrl) {
		lines.push(`Policy: ${options.policyUrl}`);
	}
	lines.push("Preferred-Languages: en");
	if (options.canonicalUrl) {
		lines.push(`Canonical: ${options.canonicalUrl}`);
	}
	return `${lines.join("\n")}\n`;
}
