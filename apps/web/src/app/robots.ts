import type { MetadataRoute } from "next";

import { SITE_URL } from "@/lib/site";

/** Private app routes never belong in search results (v5 H9). */
const PRIVATE_PATHS = [
	"/account",
	"/admin",
	"/dashboard",
	"/deploy",
	"/invite",
	"/login",
	"/servers",
	"/success",
];

export default function robots(): MetadataRoute.Robots {
	if (!SITE_URL) {
		// Previews and unconfigured deployments are never indexed.
		return { rules: { disallow: "/", userAgent: "*" } };
	}
	return {
		host: SITE_URL,
		rules: { allow: "/", disallow: PRIVATE_PATHS, userAgent: "*" },
		sitemap: `${SITE_URL}/sitemap.xml`,
	};
}
