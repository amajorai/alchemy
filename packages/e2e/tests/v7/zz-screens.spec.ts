import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, type Page } from "@playwright/test";

import { test } from "../../src/fixtures";
import {
	control,
	killGame,
	runCommand,
	waitForConsoleLine,
} from "../../src/lib/v7";
import { REPO_ROOT } from "../../src/stack/config";

// TEMPORARY: final-verification screenshots, removed after use.
const OUT = join(REPO_ROOT, ".e2e-screenshots", "v7");
const OOM_LINE = "java.lang.OutOfMemoryError: Java heap space";
const VIEWPORTS = [
	{ height: 900, name: "desktop", width: 1440 },
	{ height: 844, name: "mobile", width: 390 },
] as const;

async function shot(page: Page, name: string): Promise<void> {
	await page.screenshot({ fullPage: true, path: join(OUT, name) });
}

test("v7 screenshots", async ({ api, page, server, serverUrl }) => {
	mkdirSync(OUT, { recursive: true });
	const marker = "needle-screenshot";
	await runCommand(api, server.id, `say ${marker}`);
	await runCommand(api, server.id, "say [WARN] low tps warning line");
	await waitForConsoleLine(api, server.id, marker);

	for (const vp of VIEWPORTS) {
		await page.setViewportSize({ height: vp.height, width: vp.width });

		await page.goto(`${serverUrl}/schedules`);
		await expect(page.getByText("Start from a template").first()).toBeVisible();
		await shot(page, `schedule-templates-${vp.name}.png`);
		await page
			.getByRole("button", { name: "Daily restart with warnings" })
			.first()
			.click();
		await expect(page.getByRole("dialog").getByLabel("Name")).toHaveValue(
			"Daily restart"
		);
		await shot(page, `schedule-template-editor-${vp.name}.png`);
		await page.keyboard.press("Escape");

		await page.goto(`${serverUrl}/console`);
		await expect(
			page.getByRole("log", { name: /Server console output/ })
		).toBeVisible();
		await page.locator(".xterm-helper-textarea").focus();
		await page.keyboard.press("ControlOrMeta+f");
		const search = page.getByRole("search", { name: "Search the console" });
		await search.getByLabel("Search console").fill(marker);
		await expect(search.getByRole("status")).toBeVisible();
		await shot(page, `console-search-${vp.name}.png`);
		await search.getByLabel("Search console").press("Escape");
		await page.getByLabel("Filter console").click();
		await shot(page, `console-filter-menu-${vp.name}.png`);
		await page.getByRole("option").nth(1).click();
		await shot(page, `console-filter-applied-${vp.name}.png`);

		await page.goto(`${serverUrl}/files`);
		await expect(page.getByText("server.properties").first()).toBeVisible({
			timeout: 30_000,
		});
		const box = page.getByLabel("Search files");
		const results = page.getByRole("region", { name: "File search results" });
		await box.fill("server.prop");
		await expect(results.getByText("server.properties").first()).toBeVisible();
		await shot(page, `file-search-name-${vp.name}.png`);
		await box.fill("difficulty=");
		await box.press("Enter");
		await expect(results.getByText(/difficulty=easy/).first()).toBeVisible();
		await shot(page, `file-search-content-${vp.name}.png`);
	}

	await runCommand(api, server.id, `say ${OOM_LINE}`);
	await waitForConsoleLine(api, server.id, OOM_LINE);
	await killGame(api, server.id);
	await expect
		.poll(async () => (await api.server(server.id))?.lastCrash?.id ?? "", {
			timeout: 60_000,
		})
		.not.toBe("");
	const banner = page
		.getByRole("status")
		.filter({ hasText: /^(Crashed|Crash loop) / });
	for (const vp of VIEWPORTS) {
		await page.setViewportSize({ height: vp.height, width: vp.width });
		await page.goto(`${serverUrl}/console`);
		await expect(banner).toBeVisible();
		await shot(page, `crash-banner-${vp.name}.png`);
		await control(banner, "View details").click();
		await expect(page).toHaveURL(/\/activity#crashes$/);
		const card = page.locator("#crashes");
		await card
			.getByRole("button", { name: /Console output/ })
			.first()
			.click();
		await expect(card.getByText(OOM_LINE).first()).toBeVisible();
		await shot(page, `crashes-list-${vp.name}.png`);
	}
});
