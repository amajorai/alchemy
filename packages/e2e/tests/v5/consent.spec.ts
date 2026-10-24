import { AccountDtoSchema } from "@alchemy/shared/api";
import { LEGAL_VERSION, LegalIndexDtoSchema } from "@alchemy/shared/legal";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { clientIpHeaders, newAccount } from "../../src/lib/accounts";
import { updateUser } from "../../src/lib/db";
import { createServer } from "../../src/lib/servers";

const OUTDATED_VERSION = "2020-01-01";

test("legal pages are public and versioned, with the template banner", async ({
	api,
	page,
}) => {
	const index = LegalIndexDtoSchema.parse(await api.ok("GET", "/api/legal"));
	expect(index.version).toBe(LEGAL_VERSION);
	// The e2e stack sets no LEGAL_* placeholders: the texts are templates.
	expect(index.templateBanner).toBe(true);
	for (const doc of ["terms", "privacy", "acceptable-use", "refunds"]) {
		await page.goto(`/legal/${doc}`);
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
		await expect(page.getByText(/review with counsel/i).first()).toBeVisible();
	}
});

test("sign-up without consent is refused (UI and API)", async ({
	api,
	page,
}) => {
	const account = newAccount("noconsent");
	const response = await api.call(
		"POST",
		"/api/auth/sign-up/email",
		{
			email: account.email,
			name: account.name,
			password: account.password,
		},
		clientIpHeaders()
	);
	expect(response.status).toBeGreaterThanOrEqual(400);
	expect(response.status).toBeLessThan(500);

	await page.goto("/login?mode=sign-up");
	await page.getByLabel("Name").fill(account.name);
	await page.getByLabel("Email").fill(account.email);
	await page.getByLabel("Password", { exact: true }).fill(account.password);
	await page.getByRole("button", { name: /sign up|create account/i }).click();
	await expect(
		page.getByRole("checkbox", { name: /I agree to the/i })
	).toHaveAttribute("aria-invalid", "true");
	await expect(
		page.getByRole("heading", { name: "Check your email" })
	).toHaveCount(0);
});

test("an outdated consent blocks creates until the user re-consents in the modal", async ({
	account,
	api,
	page,
}) => {
	const fresh = AccountDtoSchema.parse(await api.ok("GET", "/api/account"));
	expect(fresh.consent?.required).toBe(false);
	expect(fresh.consent?.termsVersion).toBe(LEGAL_VERSION);

	await updateUser(account.email, { termsVersion: OUTDATED_VERSION });
	const outdated = AccountDtoSchema.parse(await api.ok("GET", "/api/account"));
	expect(outdated.consent?.required).toBe(true);

	const refused = await api.post("/api/servers", {
		acceptEula: true,
		gameId: "minecraft-java",
		location: "fsn1",
		name: "e2e-no-consent",
		planId: "spark",
	});
	expect(refused.status).toBe(403);
	expect(JSON.stringify(refused.json)).toContain("consent_required");

	await page.goto("/dashboard");
	const modal = page.getByRole("alertdialog", { name: /updated our terms/i });
	await expect(modal).toBeVisible();
	const accept = modal.getByRole("button", { name: /Accept and continue/ });
	await expect(accept).toBeDisabled();
	await modal.getByRole("checkbox", { name: /I agree to the/ }).check();
	await accept.click();
	await expect(modal).toBeHidden();

	const accepted = AccountDtoSchema.parse(await api.ok("GET", "/api/account"));
	expect(accepted.consent?.required).toBe(false);
	expect(accepted.consent?.termsVersion).toBe(LEGAL_VERSION);
	const created = await createServer(api, { name: "e2e-consented" });
	await api.delete(`/api/servers/${created.id}`);
});
