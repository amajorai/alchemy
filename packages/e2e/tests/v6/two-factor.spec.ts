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
import { parseTotpUri, totp } from "../../src/lib/totp";

const TWO_FACTOR_PAGE = /\/sign-in\/two-factor(\?|$)/;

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
		await page
			.getByLabel("Authentication code", { exact: true })
			.fill(totp(setup.params));
		await page.getByRole("button", { exact: true, name: "Verify" }).click();
		await expectSignedIn(page);
		expect((await freshSession(api))?.user.email).toBe(account.email);
	});

	const [backupCode = ""] = setup.backupCodes;
	await test.step("sign in with a backup code instead", async () => {
		await signOut(api);
		await passwordStep(page, account);
		await page.getByRole("button", { name: "Use a backup code" }).click();
		await page.getByLabel("Backup code", { exact: true }).fill(backupCode);
		await page.getByRole("button", { exact: true, name: "Verify" }).click();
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

test("2FA: the one-time backup codes cannot be dismissed by accident", async ({
	account,
	page,
}) => {
	await useOwnClientIp(page);
	await page.goto("/account/security");
	await page.getByRole("button", { name: "Turn on two-factor" }).click();

	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Password", { exact: true }).fill(account.password);
	await dialog.getByRole("button", { exact: true, name: "Continue" }).click();

	await dialog.getByText("Can't scan it? Enter this key instead").click();
	const key = (await dialog.locator("details code").innerText()).replace(
		/\s+/g,
		""
	);
	const params = parseTotpUri(`otpauth://totp/e2e?secret=${key}`);
	await dialog
		.getByLabel("Authentication code", { exact: true })
		.fill(totp(params));
	await dialog
		.getByRole("button", { exact: true, name: "Verify and turn on" })
		.click();

	const codes = page.getByRole("list", { name: "Backup codes" });
	await expect(codes.getByRole("listitem")).toHaveCount(BACKUP_CODE_COUNT);

	await test.step("Escape and a backdrop click keep the codes on screen", async () => {
		await page.keyboard.press("Escape");
		await expect(codes).toBeVisible();
		await page.mouse.click(5, 5);
		await expect(codes).toBeVisible();
		await expect(
			dialog.getByRole("button", { exact: true, name: "Close" })
		).toHaveCount(0);
	});

	await page
		.getByRole("button", { exact: true, name: "I saved my codes" })
		.click();
	await expect(codes).toHaveCount(0);
	await expect(page.getByText("Two-factor authentication is on")).toBeVisible();
});
