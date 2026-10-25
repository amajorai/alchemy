import { randomBytes } from "node:crypto";

import {
	type AccountSecurityDto,
	type AccountSessionDto,
	AccountSessionsResponseSchema,
	BACKUP_CODE_COUNT,
} from "@alchemy/shared/account-security";
import { AccountDtoSchema } from "@alchemy/shared/api";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";

import { API_URL } from "../stack/config";
import type { Account } from "./accounts";
import { clientIpHeaders } from "./accounts";
import type { Api } from "./api";
import { parseTotpUri, type TotpParams, totp } from "./totp";

/**
 * Helpers for the v6 account-security specs (U6 password reset, L8 2FA,
 * sessions and audit). They call Better Auth's endpoints exactly as the
 * clients do (see the module doc of `@alchemy/shared/account-security`).
 */

/** The reset link in the "Reset your password" mail: it hits the API, which redirects to the web page. */
export const RESET_LINK = /\/api\/auth\/reset-password\/[^/?\s]+/;

const EnableTwoFactorSchema = z.object({
	backupCodes: z.array(z.string()).length(BACKUP_CODE_COUNT),
	totpURI: z.string().startsWith("otpauth://totp/"),
});
const TwoFactorRedirectSchema = z.object({
	twoFactorRedirect: z.literal(true),
});

export interface TwoFactorSetup {
	backupCodes: string[];
	params: TotpParams;
	totpURI: string;
}

/** `AccountDto.security` of the signed-in user (v6 API). */
export async function accountSecurity(api: Api): Promise<AccountSecurityDto> {
	const account = AccountDtoSchema.parse(await api.ok("GET", "/api/account"));
	expect(account.security, "GET /api/account has security (v6)").toBeTruthy();
	return account.security as AccountSecurityDto;
}

/** Turn 2FA on: password, "scan" the TOTP URI, verify the first code. */
export async function enableTwoFactor(
	api: Api,
	account: Account
): Promise<TwoFactorSetup> {
	const enabled = EnableTwoFactorSchema.parse(
		await api.ok("POST", "/api/auth/two-factor/enable", {
			password: account.password,
		})
	);
	const params = parseTotpUri(enabled.totpURI);
	await api.ok("POST", "/api/auth/two-factor/verify-totp", {
		code: totp(params),
		trustDevice: false,
	});
	return { ...enabled, params };
}

export async function disableTwoFactor(
	api: Api,
	account: Account
): Promise<void> {
	await api.ok("POST", "/api/auth/two-factor/disable", {
		password: account.password,
	});
}

export async function signOut(api: Api): Promise<void> {
	await api.ok("POST", "/api/auth/sign-out", {});
}

/**
 * Password sign-in of a 2FA user: Better Auth answers `twoFactorRedirect`
 * and sets only the short-lived two-factor cookie (no session yet).
 */
export async function signInExpectingChallenge(
	api: Api,
	account: Account
): Promise<void> {
	const response = await api.call(
		"POST",
		"/api/auth/sign-in/email",
		{ email: account.email, password: account.password },
		clientIpHeaders()
	);
	expect(response.status, JSON.stringify(response.json)).toBe(200);
	TwoFactorRedirectSchema.parse(response.json);
}

export async function listSessions(api: Api): Promise<AccountSessionDto[]> {
	return AccountSessionsResponseSchema.parse(
		await api.ok("GET", "/api/account/sessions")
	).sessions;
}

/**
 * Give the page's own API calls a distinct client address, as `Api` does
 * for its requests: Better Auth rate-limits per IP, and every browser in
 * the stack otherwise shares 127.0.0.1 (the password-reset request is
 * limited to 3 per 15 minutes per IP).
 */
export async function useOwnClientIp(page: Page): Promise<void> {
	const [a = 0, b = 0] = randomBytes(2);
	const ip = `198.20.${a}.${b}`;
	await page.route(`${API_URL}/**`, (route) =>
		route.continue({
			headers: { ...route.request().headers(), "x-forwarded-for": ip },
		})
	);
}
