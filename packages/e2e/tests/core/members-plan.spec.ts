import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { newAccount, signUp } from "../../src/lib/accounts";
import { Api } from "../../src/lib/api";
import { isRunning, waitForServer } from "../../src/lib/servers";
import { WEB_URL } from "../../src/stack/config";

const PLAN_CHANGE_TIMEOUT_MS = 180_000;

test("members: invite a viewer who accepts and only gets read access", async ({
	browser,
	page,
	server,
	serverUrl,
}) => {
	const member = newAccount("member", "Member Two");

	let link = "";
	await test.step("owner invites by email and gets a link", async () => {
		await page.goto(`${serverUrl}/settings`);
		await page.getByLabel("Invite by email").fill(member.email);
		await page.getByRole("button", { name: /Send invite/ }).click();
		const code = page.locator("code").filter({ hasText: "/invite/" }).first();
		await expect(code).toBeVisible();
		link = (await code.textContent())?.trim() ?? "";
		expect(link).toContain("/invite/");
	});

	const memberContext = await browser.newContext();
	const memberPage = await memberContext.newPage();
	const memberApi = new Api(memberContext.request);

	await test.step("invitee signs up and accepts", async () => {
		await signUp(memberApi, member);
		await memberPage.goto(link);
		await memberPage.getByRole("button", { name: /Accept invitation/ }).click();
		await memberPage.waitForURL(/\/servers\//);
	});

	await test.step("the server shows as Shared on the member's dashboard", async () => {
		await memberPage.goto(`${WEB_URL}/dashboard`);
		await expect(memberPage.getByText(server.name).first()).toBeVisible();
		await expect(
			memberPage.getByText("Shared", { exact: true }).first()
		).toBeVisible();
	});

	await test.step("viewer cannot write files (UI and API)", async () => {
		const put = await memberApi.put(`/api/servers/${server.id}/files/content`, {
			content: "hacked",
			path: "notes.txt",
		});
		expect(put.status).toBe(403);
		await memberPage.goto(`${serverUrl}/console`);
		const nav = memberPage.getByRole("navigation").last();
		await expect(nav).not.toContainText(/Schedules|Mods/);
	});

	await memberContext.close();
});

test("plan change spark -> ember completes and the panel shows Ember", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	test.setTimeout(PLAN_CHANGE_TIMEOUT_MS + 60_000);
	await page.goto(`${serverUrl}/settings`);
	await page
		.getByRole("button", { name: /^Ember/ })
		.first()
		.click();
	await page.getByRole("button", { name: "Change to Ember" }).click();
	await page
		.getByRole("alertdialog")
		.getByRole("button", { name: "Change plan" })
		.click();
	await waitForServer(
		api,
		server.id,
		(s) => isRunning(s) && s?.planId === "ember" && !s.pendingPlanId,
		"running on Ember",
		PLAN_CHANGE_TIMEOUT_MS
	);
	await page.reload();
	await expect(page.getByText(/You're on Ember/)).toBeVisible();
});
