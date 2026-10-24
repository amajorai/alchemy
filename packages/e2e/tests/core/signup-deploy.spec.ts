import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { currentSession, newAccount } from "../../src/lib/accounts";
import { VERIFY_LINK, waitForLink } from "../../src/lib/mail";
import { deleteServer, isRunning, waitForServer } from "../../src/lib/servers";

const SERVER_PATH = /\/servers\/([^/?#]+)$/;

test("landing and pricing render for signed-out visitors", async ({ page }) => {
	await page.goto("/");
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	await page.goto("/pricing");
	await expect(
		page.getByRole("heading", { level: 1, name: /One VM per server/ })
	).toBeVisible();
	await expect(page.getByText("Spark").first()).toBeVisible();
});

test("sign up in the UI, verify by email, deploy through the wizard until running", async ({
	api,
	page,
}) => {
	const account = newAccount("signup");

	await test.step("sign up shows 'Check your email'", async () => {
		await page.goto("/login?mode=sign-up");
		await page.getByLabel("Name").fill(account.name);
		await page.getByLabel("Email").fill(account.email);
		await page.getByLabel("Password", { exact: true }).fill(account.password);
		// v5 B6: consent to the current terms is required.
		await page.getByRole("checkbox", { name: /I agree to the/i }).check();
		await page.getByRole("button", { name: /sign up|create account/i }).click();
		await expect(
			page.getByRole("heading", { name: "Check your email" })
		).toBeVisible();
	});

	await test.step("the emailed link signs the user in", async () => {
		const link = await waitForLink(account.email, VERIFY_LINK);
		await page.goto(link);
		const session = await currentSession(api);
		expect(session?.user.email).toBe(account.email);
	});

	let serverId = "";
	await test.step("deploy wizard: game, plan, region, configure", async () => {
		await page.goto("/deploy");
		await page
			.getByRole("radio", { name: /Minecraft: Java/ })
			.check({ force: true });
		await page
			.getByRole("button", { name: /Continue/ })
			.first()
			.click();
		// By plan id: the trial card is also named "Spark".
		await page
			.getByRole("radio")
			.and(page.locator('[value="spark"]'))
			.check({ force: true });
		await page
			.getByRole("button", { name: /Continue/ })
			.first()
			.click();
		await page
			.getByRole("radio", { name: /Falkenstein/ })
			.check({ force: true });
		await page
			.getByRole("button", { name: /Continue/ })
			.first()
			.click();
		await page.getByLabel("Server name").fill("e2e-survival");
		// v5 B7: Minecraft servers need the EULA accepted.
		await page
			.getByRole("checkbox", { name: /Minecraft End User License Agreement/ })
			.check();
		await page
			.getByRole("button", { name: /Deploy server/ })
			.last()
			.click();
		await page.waitForURL(SERVER_PATH);
		serverId = SERVER_PATH.exec(new URL(page.url()).pathname)?.[1] ?? "";
		expect(serverId).not.toBe("");
	});

	await test.step("the overview reaches Running", async () => {
		await waitForServer(api, serverId, isRunning, "running");
		await expect(page.getByText(/running/i).first()).toBeVisible({
			timeout: 60_000,
		});
	});

	await deleteServer(api, serverId);
});
