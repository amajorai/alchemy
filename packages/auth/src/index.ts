import type { Database } from "@alchemy/db";
import {
	type AccountAuditEventType,
	BACKUP_CODE_COUNT,
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH,
	PASSWORD_RESET_TOKEN_TTL_SECONDS,
	TOTP_DIGITS,
	TOTP_PERIOD_SECONDS,
	TRUSTED_DEVICE_DAYS,
	TWO_FACTOR_ISSUER,
} from "@alchemy/shared/account-security";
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
import {
	type BetterAuthOptions,
	type BetterAuthPlugin,
	betterAuth,
} from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { bearer, twoFactor } from "better-auth/plugins";

import { createPolarClient, type PolarServer } from "./lib/payments";

/** v7 L3a: one entry of the versioned platform secret keyring. */
export interface VersionedSecret {
	value: string;
	version: number;
}

export interface AuthConfig {
	/**
	 * Legacy single secret. With {@link AuthConfig.BETTER_AUTH_SECRETS} it
	 * only decrypts payloads that predate the versioned envelope, and must
	 * equal one of the keyring's entries (createAuth throws otherwise).
	 */
	BETTER_AUTH_SECRET: string;
	/**
	 * v7 L3a: versioned secrets (`BETTER_AUTH_SECRETS`), current first.
	 * Better Auth encrypts with the first and decrypts with every entry;
	 * session cookies are signed and verified with the first only.
	 */
	BETTER_AUTH_SECRETS?: readonly VersionedSecret[] | null;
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

/**
 * v6 L8: request header carrying the client address the API server
 * resolved with its trusted-proxy rules (`clientIp`). The server sets it
 * (and drops any client-sent value) before handing a request to Better
 * Auth, which reads only this header for rate limits and sessions.
 */
export const CLIENT_IP_HEADER = "x-alchemy-client-ip";

/** v6 U6: `/request-password-reset` requests per IP per window. */
export const PASSWORD_RESET_REQUEST_LIMIT = {
	max: 3,
	window: 15 * 60,
} as const;

/** Polar webhook handlers the API server injects (all optional). */
export type PolarWebhookHandlers = Omit<WebhooksOptions, "secret">;

/** Verification mail to deliver (the link verifies the address and signs in). */
export interface VerificationEmail {
	url: string;
	user: { email: string; name: string };
}

/** v6 U6: password reset mail to deliver (the link lands on the web reset page). */
export interface PasswordResetEmail {
	url: string;
	user: { email: string; name: string };
}

/**
 * v6 L8: an account security event for the audit log (`account.*`),
 * with the request's client IP (`CLIENT_IP_HEADER`) and user agent.
 */
export interface AccountAuthEvent {
	ip: string | null;
	metadata?: Record<string, unknown>;
	type: AccountAuditEventType;
	userAgent: string | null;
	userId: string;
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
	 * v6 L8: receives sign-ins, password changes and 2FA changes for the
	 * account audit log. Failures are swallowed (auditing never blocks auth).
	 */
	onAccountEvent?: (event: AccountAuthEvent) => Promise<void> | void;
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
	 * v6 U6: delivers password reset links (`/request-password-reset`).
	 * Required in production (createAuth throws without one); without it
	 * password reset is unavailable.
	 */
	sendResetPassword?: (email: PasswordResetEmail) => Promise<void>;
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

/**
 * v6 L8: TOTP + backup codes. API keys and bearer tokens are unaffected by
 * design: keys are created inside a (2FA) session and are scoped, revocable
 * credentials of their own.
 */
export function twoFactorPlugin() {
	return twoFactor({
		backupCodeOptions: { amount: BACKUP_CODE_COUNT },
		issuer: TWO_FACTOR_ISSUER,
		totpOptions: { digits: TOTP_DIGITS, period: TOTP_PERIOD_SECONDS },
		trustDeviceMaxAge: TRUSTED_DEVICE_DAYS * 24 * 60 * 60,
	});
}

const TRUNCATED_USER_AGENT_CHARS = 512;

/** v6 L8: the client address and user agent of a Better Auth request. */
export function requestOrigin(headers: Headers | null | undefined): {
	ip: string | null;
	userAgent: string | null;
} {
	const ip = headers?.get(CLIENT_IP_HEADER)?.trim() || null;
	const userAgent =
		headers?.get("user-agent")?.trim().slice(0, TRUNCATED_USER_AGENT_CHARS) ||
		null;
	return { ip, userAgent };
}

/** Sign-in paths whose new session is a completed sign-in. */
const SIGN_IN_PATHS: readonly [prefix: string, method: string][] = [
	["/sign-in/email", "password"],
	["/sign-in/social", "social"],
	["/callback/", "social"],
	["/verify-email", "email_verification"],
];
/** Second-factor checks: a sign-in when no session existed before. */
const TWO_FACTOR_VERIFY_PATHS: Record<string, string> = {
	"/two-factor/verify-backup-code": "backup_code",
	"/two-factor/verify-otp": "otp",
	"/two-factor/verify-totp": "totp",
};

interface AuditHookContext {
	context: {
		newSession?: { user: { id: string } } | null;
		returned?: unknown;
		session?: { user: { id: string } } | null;
	};
	headers?: Headers;
	path?: string;
}

/**
 * v6 L8: the audit event a finished Better Auth request implies, or null.
 * Runs after the `twoFactor` plugin's hook, so a password sign-in that
 * still needs its second factor (no session yet) is not a sign-in.
 */
export function accountEventOf(
	ctx: AuditHookContext
): Omit<AccountAuthEvent, "ip" | "userAgent"> | null {
	const { context, path = "" } = ctx;
	if (
		context.returned instanceof APIError ||
		context.returned instanceof Error
	) {
		return null;
	}
	const created = context.newSession?.user.id ?? null;
	const existing = context.session?.user.id ?? null;
	const signIn = SIGN_IN_PATHS.find(([prefix]) => path.startsWith(prefix));
	if (signIn && created) {
		return {
			metadata: { method: signIn[1] },
			type: "account.sign_in",
			userId: created,
		};
	}
	const factor = TWO_FACTOR_VERIFY_PATHS[path];
	if (factor && created && !existing) {
		return {
			metadata: { method: factor },
			type: "account.sign_in",
			userId: created,
		};
	}
	// The first TOTP check of a session (setup) turns 2FA on: Better Auth
	// then rotates the session.
	if (path === "/two-factor/verify-totp" && created && existing) {
		return { type: "account.two_factor_enabled", userId: existing };
	}
	if (path === "/two-factor/disable" && existing) {
		return { type: "account.two_factor_disabled", userId: existing };
	}
	if (path === "/two-factor/generate-backup-codes" && existing) {
		return { type: "account.backup_codes_regenerated", userId: existing };
	}
	if (path === "/change-password" && existing) {
		return {
			metadata: { via: "change_password" },
			type: "account.password_changed",
			userId: existing,
		};
	}
	return null;
}

async function emitAccountEvent(
	onAccountEvent: CreateAuthOptions["onAccountEvent"],
	event: AccountAuthEvent
): Promise<void> {
	try {
		await onAccountEvent?.(event);
	} catch {
		// Auditing is best effort; it never fails a sign-in.
	}
}

/** Better Auth's verification rows of password reset links. */
const RESET_TOKEN_IDENTIFIER = /^reset-password:/;

/**
 * v6: delete every live password reset link of `userId` (Better Auth
 * consumes only the token used; siblings would stay valid for their hour).
 */
export async function revokeResetTokens(
	database: Pick<Database, "collection">,
	userId: string
): Promise<void> {
	await database
		.collection("verification")
		.deleteMany({ identifier: RESET_TOKEN_IDENTIFIER, value: userId });
}

/**
 * v6 U6: send the reset mail and record the audit event off the request
 * path. Errors are logged, never surfaced to the caller.
 */
function deliverInBackground(
	send: (email: PasswordResetEmail) => Promise<void>,
	onAccountEvent: CreateAuthOptions["onAccountEvent"],
	{
		url,
		user,
	}: { url: string; user: { email: string; id: string; name: string } },
	origin: { ip: string | null; userAgent: string | null }
): void {
	const run = async () => {
		await send({ url, user: { email: user.email, name: user.name } });
		await emitAccountEvent(onAccountEvent, {
			type: "account.password_reset_requested",
			userId: user.id,
			...origin,
		});
	};
	run().catch((error: unknown) => {
		console.error(
			"[auth] password reset mail failed:",
			error instanceof Error ? error.message : String(error)
		);
	});
}

/**
 * v6 L8: a plugin (listed after `twoFactor`) whose after-hook reports
 * account events. Plugin hooks run in plugin order, after `hooks.after`.
 */
function accountAuditPlugin(
	onAccountEvent: CreateAuthOptions["onAccountEvent"]
) {
	return {
		hooks: {
			after: [
				{
					handler: createAuthMiddleware(async (ctx) => {
						const event = accountEventOf(ctx as unknown as AuditHookContext);
						if (event) {
							await emitAccountEvent(onAccountEvent, {
								...event,
								...requestOrigin(ctx.headers),
							});
						}
					}),
					matcher: () => Boolean(onAccountEvent),
				},
			],
		},
		id: "alchemy-account-audit",
	} satisfies BetterAuthPlugin;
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
	const { onAccountEvent, sendResetPassword, sendVerificationEmail } = options;
	const requireTermsConsent = options.requireTermsConsent ?? true;
	if (options.nodeEnv === "production" && !sendVerificationEmail) {
		throw new Error(
			"Email verification is required in production: configure RESEND_API_KEY and EMAIL_FROM"
		);
	}
	if (options.nodeEnv === "production" && !sendResetPassword) {
		throw new Error(
			"Password reset mail is required in production: configure RESEND_API_KEY and EMAIL_FROM"
		);
	}
	const config = {
		advanced: {
			defaultCookieAttributes: {
				httpOnly: true,
				sameSite: options.cookieSameSite ?? "lax",
				secure: true,
			},
			// v6 L8: the address the API resolved (trusted proxies only);
			// rate limits and `session.ipAddress` use it.
			ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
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
			maxPasswordLength: PASSWORD_MAX_LENGTH,
			minPasswordLength: PASSWORD_MIN_LENGTH,
			// v6 U6: the reset link signs every device out.
			onPasswordReset: async (
				{ user }: { user: { id: string } },
				request?: Request
			) => {
				// v6: a reset link captured before this reset (another
				// `reset-password:*` row of the user) must not reset it again.
				await revokeResetTokens(database, user.id);
				await emitAccountEvent(onAccountEvent, {
					metadata: { via: "reset" },
					type: "account.password_changed",
					userId: user.id,
					...requestOrigin(request?.headers),
				});
			},
			requireEmailVerification:
				options.nodeEnv === "production" || Boolean(sendVerificationEmail),
			resetPasswordTokenExpiresIn: PASSWORD_RESET_TOKEN_TTL_SECONDS,
			revokeSessionsOnPasswordReset: true,
			...(sendResetPassword
				? {
						sendResetPassword: (
							{
								url,
								user,
							}: {
								url: string;
								user: { email: string; id: string; name: string };
							},
							request?: Request
						) => {
							// v6 U6: not awaited. A mail round trip (or a mail
							// failure) only for known addresses would make this
							// endpoint an account-enumeration oracle.
							deliverInBackground(
								sendResetPassword,
								onAccountEvent,
								{ url, user },
								requestOrigin(request?.headers)
							);
							return Promise.resolve();
						},
					}
				: {}),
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
		plugins: [
			...polarPlugins(env, options),
			expo(),
			bearer(),
			apiKeyPlugin(),
			twoFactorPlugin(),
			// After twoFactor: its hook decides whether a sign-in is complete.
			accountAuditPlugin(onAccountEvent),
		],
		// v3 H14: limits sign-in / sign-up attempts across API instances.
		// v6 U6: reset requests are capped harder (mail bombing).
		rateLimit: {
			customRules: { "/request-password-reset": PASSWORD_RESET_REQUEST_LIMIT },
			enabled: true,
			storage: "database",
		},
		secret: env.BETTER_AUTH_SECRET,
		// v7 L3a: an explicit keyring (also stops Better Auth from reading
		// BETTER_AUTH_SECRETS from process.env in its own format).
		...authSecrets(env),
		session: {
			cookieCache: { enabled: true, maxAge: SESSION_COOKIE_CACHE_SECONDS },
		},
		trustedOrigins: trustedOrigins(env, options),
		user: { additionalFields: USER_CONSENT_FIELDS },
	} satisfies BetterAuthOptions;
	return betterAuth(config);
}

/**
 * v7 L3a: `secrets` for Better Auth when a keyring is configured with more
 * than one key or a current key other than the legacy secret; nothing
 * otherwise (the single `secret` keeps today's behaviour byte for byte).
 */
export function authSecrets(
	env: Pick<AuthConfig, "BETTER_AUTH_SECRET" | "BETTER_AUTH_SECRETS">
): { secrets?: { value: string; version: number }[] } {
	const keyring = env.BETTER_AUTH_SECRETS ?? [];
	// v7 review: BETTER_AUTH_SECRET is Better Auth's legacy key (bare-hex
	// payloads from before the keyring); outside the keyring it would keep a
	// dropped (e.g. leaked) secret alive.
	if (
		keyring.length > 0 &&
		!keyring.some((entry) => entry.value === env.BETTER_AUTH_SECRET)
	) {
		throw new Error(
			"BETTER_AUTH_SECRET must equal one BETTER_AUTH_SECRETS entry"
		);
	}
	const single =
		keyring.length === 0 ||
		(keyring.length === 1 && keyring[0]?.value === env.BETTER_AUTH_SECRET);
	if (single) {
		return {};
	}
	return {
		secrets: keyring.map((entry) => ({
			value: entry.value,
			version: entry.version,
		})),
	};
}

export type Auth = ReturnType<typeof createAuth>;
export type Session = Auth["$Infer"]["Session"];
