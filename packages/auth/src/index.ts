import type { Database } from "@alchemy/db";
import { expo } from "@better-auth/expo";
import {
	checkout,
	polar,
	portal,
	type WebhooksOptions,
	webhooks,
} from "@polar-sh/better-auth";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { bearer } from "better-auth/plugins";

import {
	createPolarClient,
	type PolarServer,
	parsePolarProducts,
} from "./lib/payments";

export interface AuthConfig {
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL: string;
	CORS_ORIGIN: string;
	/** When unset, the Polar plugin (checkout, portal, webhooks) is disabled. */
	POLAR_ACCESS_TOKEN?: string | null;
	/** JSON `{ "<plan slug>": "<polar product id>" }`; overridden by `options.polarProducts`. */
	POLAR_PRODUCTS?: string | Record<string, string> | null;
	POLAR_SERVER?: PolarServer | null;
	POLAR_SUCCESS_URL: string;
	/** When set, the Polar `webhooks` plugin is mounted at `/api/auth/polar/webhooks`. */
	POLAR_WEBHOOK_SECRET?: string | null;
}

/** Polar webhook handlers the API server injects (all optional). */
export type PolarWebhookHandlers = Omit<WebhooksOptions, "secret">;

export interface CreateAuthOptions {
	/** Extra trusted origins (desktop apps, browser extension, additional web origins). */
	desktopOrigins?: readonly string[];
	/** Plan slug -> Polar product id map for the checkout plugin. */
	polarProducts?: Record<string, string>;
	/** Webhook handlers (used only when `POLAR_WEBHOOK_SECRET` is set). */
	webhooks?: PolarWebhookHandlers;
}

function polarPlugins(env: AuthConfig, options: CreateAuthOptions) {
	if (!env.POLAR_ACCESS_TOKEN) {
		return [];
	}
	const products =
		options.polarProducts ?? parsePolarProducts(env.POLAR_PRODUCTS);
	return [
		polar({
			client: createPolarClient({
				POLAR_ACCESS_TOKEN: env.POLAR_ACCESS_TOKEN,
				POLAR_SERVER: env.POLAR_SERVER ?? "sandbox",
			}),
			createCustomerOnSignUp: true,
			use: [
				checkout({
					authenticatedUsersOnly: true,
					products: Object.entries(products).map(([slug, productId]) => ({
						productId,
						slug,
					})),
					successUrl: env.POLAR_SUCCESS_URL,
				}),
				portal(),
				...(env.POLAR_WEBHOOK_SECRET
					? [
							webhooks({
								...options.webhooks,
								secret: env.POLAR_WEBHOOK_SECRET,
							}),
						]
					: []),
			],
		}),
	];
}

/**
 * Create the Better Auth instance. The third argument may be the legacy
 * `desktopOrigins` array or a `CreateAuthOptions` object.
 */
export function createAuth(
	env: AuthConfig,
	database: Database,
	optionsOrOrigins: readonly string[] | CreateAuthOptions = []
) {
	const options: CreateAuthOptions = Array.isArray(optionsOrOrigins)
		? { desktopOrigins: optionsOrOrigins as readonly string[] }
		: (optionsOrOrigins as CreateAuthOptions);
	const config = {
		advanced: {
			defaultCookieAttributes: {
				httpOnly: true,
				sameSite: "none",
				secure: true,
			},
		},
		baseURL: env.BETTER_AUTH_URL,
		database: mongodbAdapter(database),
		emailAndPassword: { enabled: true },
		plugins: [...polarPlugins(env, options), expo(), bearer()],
		secret: env.BETTER_AUTH_SECRET,
		trustedOrigins: [
			env.CORS_ORIGIN,
			...(options.desktopOrigins ?? []),
			"alchemy://",
			"exp://",
			"http://localhost:8081",
		],
	} satisfies BetterAuthOptions;
	return betterAuth(config);
}

export type Auth = ReturnType<typeof createAuth>;
export type Session = Auth["$Infer"]["Session"];
