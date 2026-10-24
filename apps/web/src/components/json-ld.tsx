import { serializeJsonLd } from "@/lib/structured-data";

/** Structured data for search engines (v5 H9); content is escaped JSON. */
export function JsonLd({ data }: { data: Record<string, unknown> }) {
	return (
		<script
			// biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD must be raw JSON; serializeJsonLd escapes "<".
			dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }}
			type="application/ld+json"
		/>
	);
}
