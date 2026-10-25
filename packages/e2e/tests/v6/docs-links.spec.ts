import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { DOCS_URL, WEB_URL } from "../../src/stack/config";

/**
 * v6 CI-6: the e2e web build is made with NEXT_PUBLIC_DOCS_URL set to the
 * local docs URL (ALLOW_LOCAL_DOCS_URL=1), so the docs links are rendered
 * and point there. The docs site is not part of the stack: only the hrefs
 * are asserted.
 */
test("header and footer docs links point at the configured docs site", async ({
	browser,
}) => {
	const anonymous = await browser.newContext();
	const page = await anonymous.newPage();
	await page.goto(`${WEB_URL}/`);
	const header = page.getByRole("banner");
	const headerDocs = header.getByRole("link", { name: /^Docs/ }).first();
	await expect(headerDocs).toHaveAttribute("href", DOCS_URL);
	await expect(headerDocs).toHaveAttribute("target", "_blank");
	await expect(headerDocs).toHaveAttribute("rel", /noopener/);
	const footerDocs = page
		.getByRole("contentinfo")
		.getByRole("link", { exact: true, name: "Documentation" });
	await expect(footerDocs).toHaveAttribute("href", DOCS_URL);
	await anonymous.close();
});
