import { expect, type Page } from "@playwright/test";

import { test } from "../../src/fixtures";
import { WEB_URL } from "../../src/stack/config";

const MAX_TABS = 80;
const MOBILE = {
	deviceScaleFactor: 2,
	hasTouch: true,
	isMobile: true,
	viewport: { height: 844, width: 390 },
};
const PANEL_TABS = ["", "console", "files", "backups", "activity", "settings"];

function horizontalOverflow(page: Page): Promise<number> {
	return page.evaluate(
		() => document.documentElement.scrollWidth - window.innerWidth
	);
}

function focusedText(page: Page): Promise<string> {
	return page.evaluate(() => {
		const el = document.activeElement as HTMLElement | null;
		return (el?.innerText || el?.getAttribute("aria-label") || "").trim();
	});
}

async function tabUntil(page: Page, matches: (text: string) => boolean) {
	for (let i = 0; i < MAX_TABS; i += 1) {
		await page.keyboard.press("Tab");
		if (matches(await focusedText(page))) {
			return;
		}
	}
	throw new Error("keyboard focus never reached the target");
}

test("dashboard lists the server", async ({ page, server }) => {
	await page.goto(`${WEB_URL}/dashboard`);
	await expect(page.getByText(server.name).first()).toBeVisible();
});

test("keyboard: skip link, dialog focus moves in and is restored on Escape", async ({
	page,
	serverUrl,
}) => {
	await page.goto(`${WEB_URL}/dashboard`);
	await page.keyboard.press("Tab");
	expect(await focusedText(page)).toMatch(/Skip to content/);
	await page.keyboard.press("Enter");
	await expect
		.poll(() =>
			page.evaluate(() => {
				const el = document.activeElement;
				return Boolean(el?.closest("main")) || el?.tagName === "MAIN";
			})
		)
		.toBe(true);

	await page.goto(`${serverUrl}/settings`);
	await page.locator("body").click({ position: { x: 1, y: 1 } });
	await tabUntil(page, (text) => text === "Add channel");
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	expect(
		await page.evaluate(() =>
			Boolean(document.activeElement?.closest("[role=dialog]"))
		)
	).toBe(true);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect.poll(() => focusedText(page)).toBe("Add channel");
});

test("mobile: landing, dashboard and panel tabs never scroll sideways", async ({
	browser,
	context,
	server,
}) => {
	const mobile = await browser.newContext({
		...MOBILE,
		storageState: await context.storageState(),
	});
	const page = await mobile.newPage();
	await page.goto(`${WEB_URL}/`);
	expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
	await page.goto(`${WEB_URL}/dashboard`);
	await expect(page.getByText(server.name).first()).toBeVisible();
	for (const tab of PANEL_TABS) {
		const url = `${WEB_URL}/servers/${server.id}${tab ? `/${tab}` : ""}`;
		await page.goto(url);
		await page.waitForLoadState("networkidle");
		expect(
			await horizontalOverflow(page),
			`overflow on ${tab || "overview"}`
		).toBeLessThanOrEqual(0);
	}
	await mobile.close();
});
