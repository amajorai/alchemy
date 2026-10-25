import {
	BackupCodeSchema,
	FORGOT_PASSWORD_PATH,
	TotpCodeSchema,
	TRUSTED_DEVICE_DAYS,
} from "@alchemy/shared/account-security";

import { webAppUrl } from "./v5";

/**
 * v6 L8 / U6 helpers for native sign-in: the two-factor challenge that
 * Better Auth answers for users with 2FA (`{ twoFactorRedirect: true }`),
 * code validation, error mapping and the "Forgot password?" web link.
 * Pure (no Expo imports) so the flow is unit tested; the modal lives in
 * `components/two-factor-prompt.tsx`.
 */

/** Which code the user types in the prompt. */
export type TwoFactorMethod = "totp" | "backup";

/** A pending sign-in that needs a second factor. */
export interface TwoFactorChallenge {
	/** Methods the server offers (`totp`, `otp`); backup codes always work. */
	methods: readonly string[];
}

/**
 * The challenge in a sign-in response, or null when the sign-in finished
 * (no 2FA) or the body is not a Better Auth challenge.
 */
export function twoFactorChallengeOf(data: unknown): TwoFactorChallenge | null {
	if (typeof data !== "object" || data === null) {
		return null;
	}
	const body = data as {
		twoFactorMethods?: unknown;
		twoFactorRedirect?: unknown;
	};
	if (body.twoFactorRedirect !== true) {
		return null;
	}
	const methods = Array.isArray(body.twoFactorMethods)
		? body.twoFactorMethods.filter(
				(method): method is string => typeof method === "string"
			)
		: [];
	return { methods };
}

/**
 * The method the prompt opens with: the authenticator code when the server
 * offers TOTP (or does not say), else a backup code.
 */
export function initialTwoFactorMethod(
	challenge: TwoFactorChallenge
): TwoFactorMethod {
	if (challenge.methods.length === 0 || challenge.methods.includes("totp")) {
		return "totp";
	}
	return "backup";
}

export type ParsedTwoFactorCode =
	| { code: string; ok: true }
	| { message: string; ok: false };

/** Validate what the user typed (`TotpCodeSchema` strips spaces). */
export function parseTwoFactorCode(
	method: TwoFactorMethod,
	input: string
): ParsedTwoFactorCode {
	if (method === "totp") {
		const parsed = TotpCodeSchema.safeParse(input);
		return parsed.success
			? { code: parsed.data, ok: true }
			: {
					message: "Enter the 6-digit code from your authenticator app",
					ok: false,
				};
	}
	const parsed = BackupCodeSchema.safeParse(input);
	return parsed.success
		? { code: parsed.data, ok: true }
		: { message: "Enter one of your backup codes", ok: false };
}

/** Better Auth client error (`{ data, error }` style responses). */
export interface AuthClientError {
	code?: string;
	message?: string;
	status?: number;
}

/**
 * Error codes after which the challenge cannot be retried: the signed
 * two-factor cookie expired (10 minutes) or was used up, or the attempts
 * for this challenge ran out. The user has to sign in with the password
 * again.
 */
const RESTART_CODES = new Set([
	"INVALID_TWO_FACTOR_COOKIE",
	"TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
	"ACCOUNT_TEMPORARILY_LOCKED",
]);
const HTTP_TOO_MANY_REQUESTS = 429;

export interface TwoFactorFailure {
	message: string;
	/** Close the prompt and sign in again (the challenge is gone). */
	restart: boolean;
}

/** User-facing message for a failed verification. */
export function twoFactorFailure(
	method: TwoFactorMethod,
	error: AuthClientError | null | undefined
): TwoFactorFailure {
	const code = error?.code ?? "";
	if (code === "INVALID_TWO_FACTOR_COOKIE") {
		return {
			message: "The sign-in attempt expired. Sign in again.",
			restart: true,
		};
	}
	if (code === "ACCOUNT_TEMPORARILY_LOCKED") {
		return {
			message:
				"Too many failed attempts. Your account is temporarily locked; try again later.",
			restart: true,
		};
	}
	if (RESTART_CODES.has(code)) {
		return {
			message: "Too many attempts. Sign in again to get a new challenge.",
			restart: true,
		};
	}
	if (error?.status === HTTP_TOO_MANY_REQUESTS) {
		return {
			message: "Too many attempts. Wait a minute and try again.",
			restart: false,
		};
	}
	if (code === "INVALID_CODE" || code === "INVALID_BACKUP_CODE") {
		return {
			message:
				method === "totp"
					? "That code is not valid. Check your authenticator app and try again."
					: "That backup code is not valid or was already used.",
			restart: false,
		};
	}
	return {
		message: error?.message || "Verification failed. Try again.",
		restart: false,
	};
}

/** The Better Auth `twoFactor` client actions the prompt uses. */
export interface TwoFactorVerifier {
	verifyBackupCode: (body: {
		code: string;
		trustDevice?: boolean;
	}) => Promise<{ error: AuthClientError | null }>;
	verifyTotp: (body: {
		code: string;
		trustDevice?: boolean;
	}) => Promise<{ error: AuthClientError | null }>;
}

export type TwoFactorSubmitResult =
	| { status: "verified" }
	| { message: string; status: "invalid_input" }
	| { message: string; restart: boolean; status: "failed" };

/**
 * Verify the typed code. On `verified` the session cookie has been stored
 * by the Expo client plugin and `useSession` refreshes on its own.
 */
export async function submitTwoFactorCode(
	verifier: TwoFactorVerifier,
	input: { code: string; method: TwoFactorMethod; trustDevice: boolean }
): Promise<TwoFactorSubmitResult> {
	const parsed = parseTwoFactorCode(input.method, input.code);
	if (!parsed.ok) {
		return { message: parsed.message, status: "invalid_input" };
	}
	const body = { code: parsed.code, trustDevice: input.trustDevice };
	let error: AuthClientError | null;
	try {
		const result =
			input.method === "totp"
				? await verifier.verifyTotp(body)
				: await verifier.verifyBackupCode(body);
		({ error } = result);
	} catch (thrown) {
		error = {
			message: thrown instanceof Error ? thrown.message : "Verification failed",
		};
	}
	if (!error) {
		return { status: "verified" };
	}
	return { status: "failed", ...twoFactorFailure(input.method, error) };
}

/** Copy for the prompt, per method. */
export function twoFactorCopy(method: TwoFactorMethod): {
	label: string;
	placeholder: string;
	switchLabel: string;
	title: string;
} {
	if (method === "totp") {
		return {
			label: "Authentication code",
			placeholder: "123 456",
			switchLabel: "Use a backup code",
			title: "Enter the 6-digit code from your authenticator app.",
		};
	}
	return {
		label: "Backup code",
		placeholder: "xxxxx-xxxxx",
		switchLabel: "Use your authenticator app",
		title: "Enter one of the backup codes you saved when you turned on 2FA.",
	};
}

export const TRUST_DEVICE_LABEL = `Trust this device for ${TRUSTED_DEVICE_DAYS} days`;

/** `<web>/forgot-password`, or null without `EXPO_PUBLIC_WEB_URL`. */
export function forgotPasswordUrl(webUrl: string | undefined): string | null {
	return webAppUrl(webUrl, FORGOT_PASSWORD_PATH);
}
