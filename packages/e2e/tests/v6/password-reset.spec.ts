import {
	FORGOT_PASSWORD_PATH,
	PASSWORD_RESET_INVALID_TOKEN_ERROR,
	PASSWORD_RESET_PATH,
} from "@alchemy/shared/account-security";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { RESET_LINK, useOwnClientIp } from "../../src/lib/account-security";
import {
	clientIpHeaders,
	currentSession,
	freshSession,
	signIn,
} from "../../src/lib/accounts";
import { Api } from "../../src/lib/api";
import { mailsTo, waitForLink } from "../../src/lib/mail";
import { API_URL, WEB_URL } from "../../src/stack/config";

const NEW_PASSWORD = "a-brand-new-passphrase-42";

test("forgot password: mailed link, new password, old sessions revoked", async ({
	account,
	api,
	browser,
}) => {
	// The fixture's context holds the account's existing session; the reset
	// itself happens in a separate, signed-out browser.
	expect((await currentSession(api))?.user.email).toBe(account.email);
	const anon = await browser.newContext();
	const resetPage = await anon.newPage();
	await useOwnClientIp(resetPage);

	await test.step("the sign-in form links to the forgot-password page", async () => {
		await resetPage.goto("/login");
		await resetPage.getByRole("link", { name: /forgot password/i }).click();
		await expect(resetPage).toHaveURL(
			new RegExp(`${FORGOT_PASSWORD_PATH}(\\?|$)`)
		);
	});

	await test.step("request a reset: the same confirmation for any address", async () => {
		await resetPage.getByLabel("Email", { exact: true }).fill(account.email);
		await resetPage.getByRole("button", { name: "Send reset link" }).click();
		await expect(
			resetPage.getByText(/if an account exists/i).first()
		).toBeVisible();
	});

	let link = "";
	await test.step("the mail links to the API, which redirects to the reset page", async () => {
		link = await waitForLink(account.email, RESET_LINK);
		const mail = (await mailsTo(account.email)).at(-1);
		expect(mail?.subject).toMatch(/reset/i);
		await resetPage.goto(link);
		await expect(resetPage).toHaveURL(
			new RegExp(`^${WEB_URL}${PASSWORD_RESET_PATH}\\?token=`)
		);
	});

	await test.step("set a new password and land on sign-in", async () => {
		await resetPage
			.getByLabel("New password", { exact: true })
			.fill(NEW_PASSWORD);
		await resetPage
			.getByLabel("Confirm new password", { exact: true })
			.fill(NEW_PASSWORD);
		await resetPage.getByRole("button", { name: "Set new password" }).click();
		await expect(resetPage).toHaveURL(/\/login(\?|$)/);
	});

	await test.step("the old session is revoked", async () => {
		expect(await freshSession(api)).toBeNull();
	});

	await test.step("the old password fails and the new one signs in", async () => {
		const fresh = new Api(anon.request);
		const old = await fresh.call(
			"POST",
			"/api/auth/sign-in/email",
			{ email: account.email, password: account.password },
			clientIpHeaders()
		);
		expect(old.status).toBe(401);
		await signIn(fresh, { ...account, password: NEW_PASSWORD });
		expect((await currentSession(fresh))?.user.email).toBe(account.email);
	});

	await test.step("a used link is invalid afterwards", async () => {
		await resetPage.goto(link);
		await expect(resetPage).toHaveURL(
			new RegExp(`error=${PASSWORD_RESET_INVALID_TOKEN_ERROR}`)
		);
	});
	await anon.close();
});

test("an invalid or expired reset token shows the error state", async ({
	browser,
}) => {
	const anon = await browser.newContext();
	const page = await anon.newPage();
	const callback = encodeURIComponent(`${WEB_URL}${PASSWORD_RESET_PATH}`);
	await page.goto(
		`${API_URL}/api/auth/reset-password/not-a-real-token?callbackURL=${callback}`
	);
	await expect(page).toHaveURL(
		new RegExp(
			`^${WEB_URL}${PASSWORD_RESET_PATH}\\?error=${PASSWORD_RESET_INVALID_TOKEN_ERROR}`
		)
	);
	await expect(page.getByText(/invalid|expired/i).first()).toBeVisible();
	// The error state offers a new link instead of a password form.
	await expect(page.getByLabel("New password", { exact: true })).toHaveCount(0);
	const NEW_LINK = /new link|try again|request/i;
	await page
		.getByRole("link", { name: NEW_LINK })
		.or(page.getByRole("button", { name: NEW_LINK }))
		.first()
		.click();
	await expect(page).toHaveURL(new RegExp(`${FORGOT_PASSWORD_PATH}(\\?|$)`));
	await anon.close();
});
