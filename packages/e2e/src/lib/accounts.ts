import { randomBytes, randomUUID } from "node:crypto";

import { LegalIndexDtoSchema } from "@alchemy/shared/legal";
import { expect } from "@playwright/test";
import { z } from "zod";

import type { Api } from "./api";
import { VERIFY_LINK, waitForLink } from "./mail";

export const E2E_PASSWORD = "correct-horse-battery-staple";

/** A fresh client address, for auth calls that must not share a rate-limit bucket. */
export function clientIpHeaders(): Record<string, string> {
	const [a = 0, b = 0] = randomBytes(2);
	return { "X-Forwarded-For": `198.19.${a}.${b}` };
}

export interface Account {
	email: string;
	name: string;
	password: string;
}

const SessionSchema = z
	.object({ user: z.object({ email: z.string(), id: z.string() }) })
	.nullable();

/** A unique address per call, so specs never share accounts. */
export function uniqueEmail(tag: string): string {
	return `e2e-${tag}-${randomUUID().slice(0, 8)}@example.com`;
}

export function newAccount(tag: string, name = "E2E Tester"): Account {
	return { email: uniqueEmail(tag), name, password: E2E_PASSWORD };
}

/** The signed-in user of `api`'s cookie jar, or null. */
export async function currentSession(
	api: Api
): Promise<z.infer<typeof SessionSchema>> {
	const response = await api.get("/api/auth/get-session");
	expect(response.status, JSON.stringify(response.json)).toBe(200);
	return SessionSchema.parse(response.json);
}

/**
 * The signed-in user per the database, bypassing Better Auth's 5-minute
 * session cookie cache: use it to check that a session was revoked.
 */
export async function freshSession(
	api: Api
): Promise<z.infer<typeof SessionSchema>> {
	const response = await api.get(
		"/api/auth/get-session?disableCookieCache=true"
	);
	expect(response.status, JSON.stringify(response.json)).toBe(200);
	return SessionSchema.parse(response.json);
}

/**
 * Open the verification link from the mail sink in `api`'s cookie jar;
 * Better Auth signs the user in (autoSignInAfterVerification).
 */
export async function verifyEmail(api: Api, email: string): Promise<void> {
	const link = await waitForLink(email, VERIFY_LINK);
	await api.request.get(link, {
		failOnStatusCode: false,
		headers: { "X-Forwarded-For": api.clientIp },
	});
	const session = await currentSession(api);
	expect(session?.user.email, "signed in after verification").toBe(email);
}

/**
 * Sign up through the API with the current terms consent (v5 B6), then
 * verify the address. The session cookie lands in `api`'s cookie jar, which
 * is the browser context's, so pages opened afterwards are signed in.
 */
export async function signUp(api: Api, account: Account): Promise<void> {
	// The version the server asks for (GET /api/legal), not a bundled constant.
	const { version } = LegalIndexDtoSchema.parse(
		await api.ok("GET", "/api/legal")
	);
	const response = await api.call(
		"POST",
		"/api/auth/sign-up/email",
		{
			acceptTerms: true,
			email: account.email,
			name: account.name,
			password: account.password,
			termsVersion: version,
		},
		clientIpHeaders()
	);
	expect(response.status, JSON.stringify(response.json)).toBe(200);
	await verifyEmail(api, account.email);
}

export async function signIn(api: Api, account: Account): Promise<void> {
	const response = await api.call(
		"POST",
		"/api/auth/sign-in/email",
		{ email: account.email, password: account.password },
		clientIpHeaders()
	);
	expect(response.status, JSON.stringify(response.json)).toBe(200);
}
