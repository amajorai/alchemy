import { api } from "@/lib/api";
import {
	SECURITY_TXT_PATH,
	securityContactEmail,
	securityTxt,
} from "@/lib/security-txt";
import { docsHref, SITE_URL } from "@/lib/site";

/** Computed per request so `Expires` is always a year ahead (RFC 9116). */
export const dynamic = "force-dynamic";

async function catalogSupportEmail(): Promise<string | null> {
	try {
		const catalog = await api.catalog();
		return catalog.features?.supportEmail ?? null;
	} catch {
		return null;
	}
}

/** `/.well-known/security.txt` (v6 OPS-2). */
export async function GET(): Promise<Response> {
	const contactEmail = securityContactEmail(
		{
			SECURITY_CONTACT_EMAIL: process.env.SECURITY_CONTACT_EMAIL,
			SUPPORT_EMAIL: process.env.SUPPORT_EMAIL,
		},
		process.env.SECURITY_CONTACT_EMAIL || process.env.SUPPORT_EMAIL
			? null
			: await catalogSupportEmail()
	);
	if (!contactEmail) {
		return new Response("No security contact is configured.\n", {
			headers: { "Content-Type": "text/plain; charset=utf-8" },
			status: 404,
		});
	}
	const body = securityTxt({
		canonicalUrl: SITE_URL ? `${SITE_URL}${SECURITY_TXT_PATH}` : null,
		contactEmail,
		now: new Date(),
		policyUrl: docsHref("/docs/security#reporting-a-vulnerability"),
	});
	return new Response(body, {
		headers: {
			"Cache-Control": "public, max-age=3600",
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
}
