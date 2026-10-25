import {
	PLATFORM_COMPONENTS,
	PlatformStatusDtoSchema,
} from "@alchemy/shared/observability";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { API_URL, WEB_URL } from "../../src/stack/config";

const COMPONENT_IDS = Object.keys(PLATFORM_COMPONENTS).sort();

test("GET /api/status is public and every component is operational", async ({
	playwright,
}) => {
	// No cookies, no Origin: the status endpoint is public.
	const anonymous = await playwright.request.newContext();
	const response = await anonymous.get(`${API_URL}/api/status`);
	expect(response.status()).toBe(200);
	const status = PlatformStatusDtoSchema.parse(await response.json());
	expect(status.status).toBe("operational");
	expect(status.components.map((component) => component.id).sort()).toEqual(
		COMPONENT_IDS
	);
	for (const component of status.components) {
		expect(component.status, component.id).toBe("operational");
	}
	await anonymous.dispose();
});

test("/status renders the components and the footer links to it", async ({
	browser,
}) => {
	const anonymous = await browser.newContext();
	const page = await anonymous.newPage();
	await page.goto(`${WEB_URL}/`);
	const footerLink = page
		.locator("footer")
		.getByRole("link", { exact: true, name: "Status" });
	// The e2e stack sets no STATUS_PAGE_URL, so the link is the built-in page.
	await expect(footerLink).toHaveAttribute("href", "/status");
	await footerLink.click();
	await expect(page).toHaveURL(`${WEB_URL}/status`);
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	for (const { label } of Object.values(PLATFORM_COMPONENTS)) {
		await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
	}
	await expect(page.getByText(/operational/i).first()).toBeVisible();
	// The uptime legend names every tone ("Degraded", "Outage"); nothing
	// outside it may mention one.
	const legendMentions = await page
		.getByRole("list", { name: "Legend" })
		.getByText(/outage|degraded/i)
		.count();
	await expect(page.getByText(/outage|degraded/i)).toHaveCount(legendMentions);
	await anonymous.close();
});
