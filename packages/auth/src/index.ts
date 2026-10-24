import type { Database } from "@alchemy/db";
import {
	API_KEY_HEADER,
	API_KEY_LENGTH,
	API_KEY_MAX_EXPIRES_DAYS,
	API_KEY_NAME_MAX_CHARS,
	API_KEY_PREFIX,
	API_KEY_RATE_LIMIT_MAX_REQUESTS,
	API_KEY_RATE_LIMIT_WINDOW_MS,
	API_KEY_START_CHARS,
} from "@alchemy/shared/api-keys";
import { LEGAL_VERSION, SignUpConsentSchema } from "@alchemy/shared/legal";
import { apiKey } from "@better-auth/api-key";
import { expo } from "@better-auth/expo";
import {
	polar,
	portal,
	type WebhooksOptions,
	webhooks,
} from "@polar-sh/better-auth";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { APIError, createAuthMiddleware } from "better-auth/api";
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
	/** SameSite of the session cookies (v3 H14; default "lax"). */
	cookieSameSite?: "lax" | "none" | "strict";
	/** Extra trusted origins (desktop apps, browser extension, additional web origins). */
	desktopOrigins?: readonly string[];
	/**
	 * Native app schemes trusted for redirects and Origin checks (v3 H14,
	 * NATIVE_APP_ORIGINS); default `["alchemy://"]`.
	 */
	nativeOrigins?: readonly string[];
	/**
	 * v3 H14: in "production" a verification sender is mandatory (createAuth
	 * throws without one) and the Expo dev origins are not trusted.
	 */
	nodeEnv?: "development" | "production" | "test";
	/**
	 * @deprecated The generic client checkout endpoint is not mounted (it let
	 * clients attach arbitrary metadata to checkouts); kept for compatibility.
	 */
	polarProducts?: Record<string, string>;
	/**
	 * v5 B6: email sign-ups must send `acceptTerms: true` and the current
	 * `termsVersion` (`SignUpConsentSchema`); default true.
	 */
	requireTermsConsent?: boolean;
	/**
	 * Delivers email verification links. When set, sign-up sends one and
	 * email/password sign-in requires a verified address. Required in
	 * production; elsewhere, without it email verification is off (invites
	 * still require a verified address).
	 */
	sendVerificationEmail?: (email: VerificationEmail) => Promise<void>;
	/** Webhook handlers (used only when `POLAR_WEBHOOK_SECRET` is set). */
	webhooks?: PolarWebhookHandlers;
}

/** Better Auth sign-up path that needs legal consent (v5 B6). */
export const SIGN_UP_EMAIL_PATH = "/sign-up/email";

/** Error code of a sign-up without (current) consent (v5 B6). */
export const CONSENT_REQUIRED_CODE = "consent_required";

/**
 * v5 B6: `user` fields stored by Better Auth. Neither is client input
 * (`/update-user` refuses both with FIELD_NOT_ALLOWED): an email sign-up
 * that passed the consent hook gets the current `LEGAL_VERSION` and a
 * server timestamp; afterwards only `POST /api/account/consent` writes them.
 */
export const USER_CONSENT_FIELDS = {
	termsAcceptedAt: { input: false, required: false, type: "date" },
	termsVersion: { input: false, required: false, type: "string" },
} as const;

/**
 * v5 B6: why a sign-up body lacks valid consent, or null when it may
 * proceed (`acceptTerms: true` with the current `LEGAL_VERSION`).
 */
export function signUpConsentProblem(body: unknown): string | null {
	const parsed = SignUpConsentSchema.safeParse(body);
	if (!parsed.success) {
		return "Accept the Terms of Service, Privacy Policy and Acceptable Use Policy to create an account";
	}
	if (parsed.data.termsVersion !== LEGAL_VERSION) {
		return "The terms changed; reload the page and accept the current version";
	}
	return null;
}

/** v5 B6: the sign-up hook (refuses email sign-ups without consent). */
function consentHook(required: boolean) {
	return createAuthMiddleware((ctx) => {
		type Result = { context: typeof ctx } | undefined;
		if (ctx.path !== SIGN_UP_EMAIL_PATH) {
			return Promise.resolve<Result>(undefined);
		}
		const problem = required ? signUpConsentProblem(ctx.body) : null;
		if (problem) {
			return Promise.reject(
				new APIError("BAD_REQUEST", {
					code: CONSENT_REQUIRED_CODE,
					message: problem,
					version: LEGAL_VERSION,
				})
			);
		}
		// Neither is user input (`termsVersion` is server-set, see
		// `consentRecord`). Better Auth merges a hook's context over the
		// original with defu, so an omitted key would come back: blank them
		// instead (an empty `termsVersion` is ignored, not FIELD_NOT_ALLOWED).
		const body = {
			...(ctx.body as Record<string, unknown> | undefined),
			acceptTerms: false,
			termsVersion: "",
		};
		return Promise.resolve<Result>({ context: { ...ctx, body } });
	});
}

/**
 * v5 B6: the consent fields a new user is created with. Only an email
 * sign-up that the consent hook let through (which required the current
 * version) records consent; OAuth sign-ups, or any sign-up with the hook
 * off, store none and must use `POST /api/account/consent`.
 */
export function consentRecord(
	path: string | undefined,
	requireTermsConsent: boolean,
	now: Date = new Date()
): { termsAcceptedAt: Date | null; termsVersion: string | null } {
	const consented = requireTermsConsent && path === SIGN_UP_EMAIL_PATH;
	return consented
		? { termsAcceptedAt: now, termsVersion: LEGAL_VERSION }
		: { termsAcceptedAt: null, termsVersion: null };
}

/** Session cookie cache (v3 H14): sessions are re-read from Mongo every 5 min. */
export const SESSION_COOKIE_CACHE_SECONDS = 300;
/** Expo dev client / Metro origins, trusted outside production only. */
export const DEV_NATIVE_ORIGINS = ["exp://", "http://localhost:8081"] as const;
export const DEFAULT_NATIVE_ORIGINS = ["alchemy://"] as const;

/**
 * v4 F3: personal API keys (`agc_…`), stored hashed in the `apikey`
 * collection with the key scope in `metadata`. Sessions are never created
 * from keys (`enableSessionForAPIKeys` off): the API server's middleware
 * verifies them itself and intersects the scope with live access.
 */
export function apiKeyPlugin() {
	return apiKey({
		apiKeyHeaders: API_KEY_HEADER,
		defaultKeyLength: API_KEY_LENGTH,
		defaultPrefix: API_KEY_PREFIX,
		enableMetadata: true,
		enableSessionForAPIKeys: false,
		keyExpiration: {
			defaultExpiresIn: null,
			maxExpiresIn: API_KEY_MAX_EXPIRES_DAYS,
			minExpiresIn: 1,
		},
		maximumNameLength: API_KEY_NAME_MAX_CHARS,
		rateLimit: {
			enabled: true,
			maxRequests: API_KEY_RATE_LIMIT_MAX_REQUESTS,
			timeWindow: API_KEY_RATE_LIMIT_WINDOW_MS,
		},
		requireName: true,
		startingCharactersConfig: {
			charactersLength: API_KEY_START_CHARS,
			shouldStore: true,
		},
	});
}

/** Better Auth `trustedOrigins` (v3 H14). */
export function trustedOrigins(
	env: Pick<AuthConfig, "CORS_ORIGIN">,
	options: Pick<
		CreateAuthOptions,
		"desktopOrigins" | "nativeOrigins" | "nodeEnv"
	>
): string[] {
	const native =
		options.nativeOrigins && options.nativeOrigins.length > 0
			? options.nativeOrigins
			: DEFAULT_NATIVE_ORIGINS;
	return [
		...new Set([
			env.CORS_ORIGIN,
			...(options.desktopOrigins ?? []),
			...native,
			...(options.nodeEnv === "production" ? [] : DEV_NATIVE_ORIGINS),
		]),
	];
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
	const requireTermsConsent = options.requireTermsConsent ?? true;
	if (options.nodeEnv === "production" && !sendVerificationEmail) {
		throw new Error(
			"Email verification is required in production: configure RESEND_API_KEY and EMAIL_FROM"
		);
	}
	const config = {
		advanced: {
			defaultCookieAttributes: {
				httpOnly: true,
				sameSite: options.cookieSameSite ?? "lax",
				secure: true,
			},
		},
		baseURL: env.BETTER_AUTH_URL,
		database: mongodbAdapter(database),
		databaseHooks: {
			user: {
				create: {
					// v5 B6: version and acceptance time are server-set.
					before: (
						user: Record<string, unknown>,
						ctx: { path?: string } | null | undefined
					) =>
						Promise.resolve({
							data: {
								...user,
								...consentRecord(ctx?.path, requireTermsConsent),
							},
						}),
				},
			},
		},
		emailAndPassword: {
			enabled: true,
			requireEmailVerification:
				options.nodeEnv === "production" || Boolean(sendVerificationEmail),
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
		hooks: { before: consentHook(requireTermsConsent) },
		plugins: [...polarPlugins(env, options), expo(), bearer(), apiKeyPlugin()],
		// v3 H14: limits sign-in / sign-up attempts across API instances.
		rateLimit: { enabled: true, storage: "database" },
		secret: env.BETTER_AUTH_SECRET,
		session: {
			cookieCache: { enabled: true, maxAge: SESSION_COOKIE_CACHE_SECONDS },
		},
		trustedOrigins: trustedOrigins(env, options),
		user: { additionalFields: USER_CONSENT_FIELDS },
	} satisfies BetterAuthOptions;
	return betterAuth(config);
}

export type Auth = ReturnType<typeof createAuth>;
export type Session = Auth["$Infer"]["Session"];
