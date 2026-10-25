import {
	BACKUP_CODE_COUNT,
	TWO_FACTOR_ISSUER,
} from "@alchemy/shared/account-security";
import { expect, type Page } from "@playwright/test";

import { test } from "../../src/fixtures";
import {
	accountSecurity,
	disableTwoFactor,
	enableTwoFactor,
	signInExpectingChallenge,
	signOut,
	useOwnClientIp,
} from "../../src/lib/account-security";
import { type Account, freshSession, signIn } from "../../src/lib/accounts";
import { totp } from "../../src/lib/totp";

const TWO_FACTOR_PAGE = /\/sign-in\/two-factor(\?|$)/;
const BACKUP_SWITCH = /backup code/i;

async function passwordStep(page: Page, account: Account): Promise<void> {
	await page.goto("/login");
	await page.getByLabel("Email").fill(account.email);
	await page.getByLabel("Password", { exact: true }).fill(account.password);
	await page.getByRole("button", { exact: true, name: "Sign in" }).click();
	await expect(page).toHaveURL(TWO_FACTOR_PAGE);
}

async function expectSignedIn(page: Page): Promise<void> {
	await expect(page).not.toHaveURL(TWO_FACTOR_PAGE);
	await expect(page).not.toHaveURL(/\/login(\?|$)/);
}

test("2FA: enable with TOTP, sign in with a code, then with a backup code, disable", async ({
	account,
	api,
	page,
}) => {
	await useOwnClientIp(page);
	expect((await accountSecurity(api)).twoFactorEnabled).toBe(false);

	const setup =
		await test.step("enable: password, scan the URI, verify a code", async () => {
			const enabled = await enableTwoFactor(api, account);
			const label = decodeURIComponent(new URL(enabled.totpURI).pathname);
			expect(label).toContain(account.email);
			expect(new URL(enabled.totpURI).searchParams.get("issuer")).toBe(
				TWO_FACTOR_ISSUER
			);
			expect(await accountSecurity(api)).toEqual({
				backupCodesRemaining: BACKUP_CODE_COUNT,
				twoFactorEnabled: true,
			});
			return enabled;
		});

	await test.step("a password alone no longer signs in", async () => {
		await signOut(api);
		await signInExpectingChallenge(api, account);
		expect(await freshSession(api)).toBeNull();
	});

	await test.step("sign in through the challenge page with a TOTP code", async () => {
		await passwordStep(page, account);
		await page.getByLabel(/code/i).first().fill(totp(setup.params));
		await page
			.getByRole("button", { name: /verify|continue|sign in/i })
			.click();
		await expectSignedIn(page);
		expect((await freshSession(api))?.user.email).toBe(account.email);
	});

	const [backupCode = ""] = setup.backupCodes;
	await test.step("sign in with a backup code instead", async () => {
		await signOut(api);
		await passwordStep(page, account);
		await page
			.getByRole("button", { name: BACKUP_SWITCH })
			.or(page.getByRole("switch", { name: BACKUP_SWITCH }))
			.or(page.getByRole("link", { name: BACKUP_SWITCH }))
			.first()
			.click();
		await page
			.getByLabel(/backup code/i)
			.last()
			.fill(backupCode);
		await page
			.getByRole("button", { name: /verify|continue|sign in/i })
			.click();
		await expectSignedIn(page);
		expect((await accountSecurity(api)).backupCodesRemaining).toBe(
			BACKUP_CODE_COUNT - 1
		);
	});

	await test.step("a used backup code is refused", async () => {
		await signOut(api);
		await signInExpectingChallenge(api, account);
		const reused = await api.post("/api/auth/two-factor/verify-backup-code", {
			code: backupCode,
		});
		expect(reused.status).toBeGreaterThanOrEqual(400);
		expect(await freshSession(api)).toBeNull();
		// Finish this sign-in with a TOTP code instead.
		await api.ok("POST", "/api/auth/two-factor/verify-totp", {
			code: totp(setup.params),
		});
		expect((await freshSession(api))?.user.email).toBe(account.email);
	});

	await test.step("disable: the password alone signs in again", async () => {
		await disableTwoFactor(api, account);
		expect((await accountSecurity(api)).twoFactorEnabled).toBe(false);
		await signOut(api);
		await signIn(api, account);
		expect((await freshSession(api))?.user.email).toBe(account.email);
	});
});
