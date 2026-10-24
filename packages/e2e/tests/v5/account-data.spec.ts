import { readFile } from "node:fs/promises";

import {
	ACCOUNT_DELETION_GRACE_DAYS,
	AccountDeletionStatusDtoSchema,
} from "@alchemy/shared/account-deletion";
import { AccountExportDtoSchema } from "@alchemy/shared/api";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { isGone, waitForServer } from "../../src/lib/servers";

const DAY_MS = 86_400_000;
const PURGE_TOLERANCE_MS = 60_000;

test("account export: JSON of the account, its servers and activity", async ({
	account,
	api,
	server,
}) => {
	const exported = AccountExportDtoSchema.parse(
		await api.ok("GET", "/api/account/export")
	);
	expect(exported.account.email).toBe(account.email);
	expect(exported.servers.map((s) => s.id)).toContain(server.id);
});

test("account deletion: typed email, grace period, server teardown, cancel", async ({
	account,
	api,
	server,
}) => {
	await test.step("a mismatching confirmation is refused", async () => {
		const mismatch = await api.post("/api/account/deletion", {
			confirmEmail: "someone-else@example.com",
		});
		expect(mismatch.status).toBe(400);
		expect(JSON.stringify(mismatch.json)).toContain("confirmation_mismatch");
	});

	await test.step("schedule the deletion", async () => {
		const scheduled = AccountDeletionStatusDtoSchema.parse(
			await api.ok("POST", "/api/account/deletion", {
				confirmEmail: account.email.toUpperCase(),
				reason: "e2e",
			})
		);
		expect(scheduled.state).toBe("scheduled");
		const requestedAt = Date.parse(scheduled.requestedAt ?? "");
		const purgeAt = Date.parse(scheduled.purgeAt ?? "");
		expect(
			Math.abs(purgeAt - requestedAt - ACCOUNT_DELETION_GRACE_DAYS * DAY_MS)
		).toBeLessThan(PURGE_TOLERANCE_MS);
	});

	await test.step("servers are torn down and new ones refused", async () => {
		// Server routes answer 403 deletion_pending now; follow the teardown on
		// the deletion status instead.
		await expect
			.poll(
				async () =>
					AccountDeletionStatusDtoSchema.parse(
						await api.ok("GET", "/api/account/deletion")
					).pendingServerTeardowns,
				{ message: "owned servers torn down", timeout: 120_000 }
			)
			.toBe(0);
		const refused = await api.post("/api/servers", {
			acceptEula: true,
			gameId: "minecraft-java",
			location: "fsn1",
			name: "e2e-after-delete",
			planId: "spark",
		});
		expect(refused.status).toBe(403);
		expect(JSON.stringify(refused.json)).toContain("deletion_pending");
	});

	await test.step("the export still works while deletion is pending", async () => {
		AccountExportDtoSchema.parse(await api.ok("GET", "/api/account/export"));
	});

	await test.step("cancel during the grace period", async () => {
		const cancelled = AccountDeletionStatusDtoSchema.parse(
			await api.ok("DELETE", "/api/account/deletion")
		);
		expect(cancelled.state).toBe("none");
		await waitForServer(api, server.id, isGone, "deleted with the account");
	});
});

test("account data page: download the export, schedule deletion, cancel it", async ({
	account,
	api,
	page,
}) => {
	await page.goto("/account/data");
	const download = page.waitForEvent("download");
	await page.getByRole("button", { name: "Download JSON" }).click();
	const file = await download;
	expect(file.suggestedFilename()).toMatch(/\.json$/);
	AccountExportDtoSchema.parse(
		JSON.parse(await readFile(await file.path(), "utf8"))
	);

	await expect(page.getByText("Danger zone")).toBeVisible();
	await page.getByRole("button", { name: "Delete account" }).click();
	const dialog = page.getByRole("alertdialog", {
		name: "Delete your account?",
	});
	const submit = dialog.getByRole("button", { name: "Delete account" });
	await expect(submit).toBeDisabled();
	await dialog.getByLabel(/Type your email/).fill(account.email);
	await submit.click();
	await expect(page.getByText(/Deletion scheduled/).first()).toBeVisible();
	expect(
		AccountDeletionStatusDtoSchema.parse(
			await api.ok("GET", "/api/account/deletion")
		).state
	).toBe("scheduled");

	await page.getByRole("button", { name: "Cancel deletion" }).click();
	await expect(page.getByText("Danger zone")).toBeVisible();
	expect(
		AccountDeletionStatusDtoSchema.parse(
			await api.ok("GET", "/api/account/deletion")
		).state
	).toBe("none");
});
