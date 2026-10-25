import { readFile } from "node:fs/promises";

import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { control, runCommand, waitForConsoleLine } from "../../src/lib/v7";

/** v7 P5: Ctrl/Cmd+F search over the console and "Download log". */
test("console: Ctrl+F finds a seeded line; Download log saves a .log", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	const marker = `needle-${Date.now().toString(36)}`;
	await runCommand(api, server.id, `say ${marker}`);
	await waitForConsoleLine(api, server.id, marker);
	await page.goto(`${serverUrl}/console`);
	await expect(
		page.getByRole("log", { name: "Server console output" })
	).toBeVisible();

	await test.step("Ctrl+F opens the labelled search bar and counts the match", async () => {
		// Focus on the page, outside the terminal: with the xterm textarea
		// focused, xterm.js swallows Ctrl+F today (reported to the web lane).
		await page.getByRole("heading", { level: 1 }).click();
		await page.keyboard.press("ControlOrMeta+f");
		const search = page.getByRole("search", { name: "Search the console" });
		await expect(search).toBeVisible();
		await search.getByLabel("Search console").fill(marker);
		await expect(search.getByRole("status")).toHaveText(/^(1 of 1|1 matches)$/);
		await search.getByLabel("Search console").press("Escape");
		await expect(search).toHaveCount(0);
	});

	await test.step("Download log saves <slug>-console-<iso>.log with the buffer", async () => {
		const download = page.waitForEvent("download");
		await control(page, /Download log/).click();
		const file = await download;
		expect(file.suggestedFilename()).toMatch(/-console-.+\.log$/);
		expect(await readFile(await file.path(), "utf8")).toContain(marker);
	});
});
