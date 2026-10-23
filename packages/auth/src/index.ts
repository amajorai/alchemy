import type { Database } from "@alchemy/db";
import { expo } from "@better-auth/expo";
import {
	polar,
	portal,
	type WebhooksOptions,
	webhooks,
} from "@polar-sh/better-auth";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { bearer } from "better-auth/plugins";

import { createPolarClient, type PolarServer } from "./lib/payments";

export interface AuthConfig {
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL: string;
	CORS_ORIGIN: string;
	/** When unset, the Polar plugin (portal, webhooks) is disabled. */
	POLAR_ACCESS_TOKEN?: string | null;
	/**
	 * JSON `{ "<plan slug>": "<polar product id>" }`. Unused here: checkouts are
	 * created server-side (BillingService.createCheckout), never by the client.
	 */
	POLAR_PRODUCTS?: string | Record<string, string> | null;
	POLAR_SERVER?: PolarServer | null;
	POLAR_SUCCESS_URL: string;
	/** When set, the Polar `webhooks` plugin is mounted at `/api/auth/polar/webhooks`. */
	POLAR_WEBHOOK_SECRET?: string | null;
}

/** Polar webhook handlers the API server injects (all optional). */
export type PolarWebhookHandlers = Omit<WebhooksOptions, "secret">;

/** Verification mail to deliver (the link verifies the address and signs in). */
export interface VerificationEmail {
	url: string;
	user: { email: string; name: string };
}

export interface CreateAuthOptions {
	/** Extra trusted origins (desktop apps, browser extension, additional web origins). */
	desktopOrigins?: readonly string[];
	/**
	 * @deprecated The generic client checkout endpoint is not mounted (it let
	 * clients attach arbitrary metadata to checkouts); kept for compatibility.
	 */
	polarProducts?: Record<string, string>;
	/**
	 * Delivers email verification links. When set, sign-up sends one and
	 * email/password sign-in requires a verified address; when unset, email
	 * verification is off (invites still require a verified address).
	 */
	sendVerificationEmail?: (email: VerificationEmail) => Promise<void>;
	/** Webhook handlers (used only when `POLAR_WEBHOOK_SECRET` is set). */
	webhooks?: PolarWebhookHandlers;
}

function polarPlugins(env: AuthConfig, options: CreateAuthOptions) {
	if (!env.POLAR_ACCESS_TOKEN) {
		return [];
	}
	// No `checkout()` plugin: it accepts client-chosen products and arbitrary
	// metadata, which webhooks would otherwise trust. Checkouts are created
	// server-side by the API (BillingService.createCheckout).
	return [
		polar({
			client: createPolarClient({
				POLAR_ACCESS_TOKEN: env.POLAR_ACCESS_TOKEN,
				POLAR_SERVER: env.POLAR_SERVER ?? "sandbox",
			}),
			createCustomerOnSignUp: true,
			use: [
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
	const { sendVerificationEmail } = options;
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
		emailAndPassword: {
			enabled: true,
			requireEmailVerification: Boolean(sendVerificationEmail),
		},
		...(sendVerificationEmail
			? {
					emailVerification: {
						autoSignInAfterVerification: true,
						sendOnSignUp: true,
						sendVerificationEmail: async ({
							url,
							user,
						}: {
							url: string;
							user: { email: string; name: string };
						}) => {
							await sendVerificationEmail({
								url,
								user: { email: user.email, name: user.name },
							});
						},
					},
				}
			: {}),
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
