import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";

/**
 * v7 P7: the file-manager search box. Names are searched as you type
 * (debounced); Enter searches contents. The fake game writes
 * server.properties with `difficulty=easy` on first boot.
 */
test("file search: by name, then by content opening the editor at the line", async ({
	page,
	serverUrl,
}) => {
	await page.goto(`${serverUrl}/files`);
	await expect(page.getByText("server.properties").first()).toBeVisible({
		timeout: 30_000,
	});
	const box = page
		.getByRole("searchbox", { name: /Search files/ })
		.or(page.getByLabel(/Search files/))
		.first();
	const results = page
		.getByRole("list", { name: /Search results/ })
		.or(page.getByRole("region", { name: /Search results/ }))
		.first();

	await test.step("a name search finds server.properties", async () => {
		await box.fill("server.prop");
		await expect(results.getByText("server.properties").first()).toBeVisible();
	});

	await test.step("a content search returns the line and opens the editor", async () => {
		await box.fill("difficulty=");
		await box.press("Enter");
		const hit = results.getByText(/difficulty=easy/).first();
		await expect(hit).toBeVisible();
		await expect(results.getByText(/server\.properties/).first()).toBeVisible();
		await hit.click();
		const editor = page.locator(".monaco-editor").first();
		await expect(editor).toBeVisible({ timeout: 30_000 });
		await expect(editor.locator(".view-lines")).toContainText(
			"difficulty=easy"
		);
	});
});
