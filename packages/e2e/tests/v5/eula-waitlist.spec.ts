import { JoinWaitlistResponseSchema } from "@alchemy/shared/availability";
import { MINECRAFT_EULA } from "@alchemy/shared/games";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { uniqueEmail } from "../../src/lib/accounts";
import { createServer } from "../../src/lib/servers";

test("Minecraft create is refused without the EULA; acceptance is stored", async ({
	account: _account,
	api,
	page,
}) => {
	const refused = await api.post("/api/servers", {
		gameId: "minecraft-java",
		location: "fsn1",
		name: "e2e-no-eula",
		planId: "spark",
	});
	expect(refused.status).toBe(400);
	expect(JSON.stringify(refused.json)).toContain("eula_required");

	await test.step("the wizard will not deploy until the EULA box is ticked", async () => {
		await page.goto("/deploy");
		await page
			.getByRole("radio", { name: /Minecraft: Java/ })
			.check({ force: true });
		await page
			.getByRole("button", { name: /Continue/ })
			.first()
			.click();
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
		await page.getByLabel("Server name").fill("e2e-eula");
		const eula = page.getByRole("checkbox", {
			name: /Minecraft End User License Agreement/,
		});
		await expect(
			page.getByRole("link", { name: /End User License Agreement/ })
		).toHaveAttribute("href", MINECRAFT_EULA.url);
		await page
			.getByRole("button", { name: /Deploy server/ })
			.last()
			.click();
		await expect(
			page.getByRole("alert").filter({ hasText: /license agreement/i })
		).toBeVisible();
		await expect(page).toHaveURL(/\/deploy/);
		await eula.check();
	});

	const server = await createServer(api, { name: "e2e-eula-api" });
	expect(server.eula?.required).toBe(false);
	expect(server.eula?.acceptedAt).toBeTruthy();
	expect(server.eula?.url).toBe(MINECRAFT_EULA.url);
	await api.delete(`/api/servers/${server.id}`);
});

test("US regions are coming soon: the wizard offers a waitlist, creates are refused", async ({
	account: _account,
	api,
	page,
}) => {
	const refused = await api.post("/api/servers", {
		acceptEula: true,
		gameId: "minecraft-java",
		location: "ash",
		name: "e2e-ashburn",
		planId: "spark",
	});
	expect(refused.status).toBe(409);
	expect(JSON.stringify(refused.json)).toContain("capacity_unavailable");

	const joined = await api.post("/api/waitlist", {
		email: uniqueEmail("waitlist-api"),
		location: "ash",
		reason: "region_coming_soon",
	});
	expect(joined.status).toBe(200);
	JoinWaitlistResponseSchema.parse(joined.json);

	await page.goto("/deploy");
	await page
		.getByRole("radio", { name: /Minecraft: Java/ })
		.check({ force: true });
	await page
		.getByRole("button", { name: /Continue/ })
		.first()
		.click();
	await page
		.getByRole("radio")
		.and(page.locator('[value="spark"]'))
		.check({ force: true });
	await page
		.getByRole("button", { name: /Continue/ })
		.first()
		.click();
	await expect(page.getByText(/coming soon/i).first()).toBeVisible();
	await expect(page.getByRole("radio", { name: /Ashburn/ })).toHaveCount(0);
	// The innermost element holding both the city and its "Notify me" button.
	await page
		.locator("div")
		.filter({ has: page.getByText(/^Ashburn/) })
		.filter({ has: page.getByRole("button", { name: /Notify me/ }) })
		.last()
		.getByRole("button", { name: /Notify me/ })
		.click();
	const email = page.getByLabel(/Email for the Ashburn/);
	// The form replaces the button that opened it: focus moves into it.
	await expect(email).toBeFocused();
	await email.fill(uniqueEmail("waitlist-ui"));
	const form = page.locator("form").filter({ has: email });
	const posted = page.waitForResponse(
		(response) =>
			response.url().endsWith("/api/waitlist") &&
			response.request().method() === "POST"
	);
	await form.getByRole("button", { name: "Join waitlist" }).click();
	expect((await posted).status()).toBe(200);
	// ...and to the confirmation that replaces the form, not to <body>.
	await expect(
		page.getByRole("status").filter({ hasText: /on the list/ })
	).toBeFocused();
});
