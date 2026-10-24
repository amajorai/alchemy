import { Polar } from "@polar-sh/sdk";

export type PolarServer = "sandbox" | "production";

export interface PolarClientConfig {
	POLAR_ACCESS_TOKEN: string;
	/** Defaults to "sandbox". */
	POLAR_SERVER?: PolarServer;
}

export function createPolarClient(config: PolarClientConfig): Polar {
	return new Polar({
		accessToken: config.POLAR_ACCESS_TOKEN,
		server: config.POLAR_SERVER ?? "sandbox",
	});
}

export type PolarClient = ReturnType<typeof createPolarClient>;

/**
 * Parse the `POLAR_PRODUCTS` env value (JSON object of plan slug -> Polar
 * product id) into checkout product mappings. Invalid JSON or non-string
 * values throw so misconfiguration fails fast at boot.
 */
export function parsePolarProducts(
	value: string | Record<string, string> | undefined | null
): Record<string, string> {
	if (!value) {
		return {};
	}
	const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(
			"POLAR_PRODUCTS must be a JSON object of { slug: productId }"
		);
	}
	const out: Record<string, string> = {};
	for (const [slug, productId] of Object.entries(parsed)) {
		if (typeof productId !== "string" || productId.length === 0) {
			throw new Error(`POLAR_PRODUCTS["${slug}"] must be a non-empty string`);
		}
		out[slug] = productId;
	}
	return out;
}
