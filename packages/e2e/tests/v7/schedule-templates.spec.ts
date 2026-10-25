import { SchedulesResponseSchema } from "@alchemy/shared/schedules";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";

/**
 * v7 P2: "Start from a template" in the schedules empty state prefills the
 * editor; saving "Daily restart with warnings" lists it with its next run.
 */
test("schedule template: Daily restart with warnings shows its next run", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	await page.goto(`${serverUrl}/schedules`);
	await expect(page.getByText("No schedules yet")).toBeVisible();
	await page
		.getByRole("button", { name: /Start from a template/ })
		.first()
		.click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: /Daily restart with warnings/ })
		.or(page.getByRole("option", { name: /Daily restart with warnings/ }))
		.or(page.getByRole("menuitem", { name: /Daily restart with warnings/ }))
		.first()
		.click();

	const editor = page.getByRole("dialog");
	await expect(editor.getByLabel("Name")).toHaveValue("Daily restart");
	await expect(editor.getByLabel("Cron expression")).toHaveValue("0 5 * * *");
	await editor
		.getByRole("button", { name: /^(Create schedule|Save|Create)/ })
		.first()
		.click();

	await expect(page.getByText("Daily restart").first()).toBeVisible();
	await expect(page.getByText(/Next run:\s*\S/).first()).toBeVisible();
	const { schedules } = SchedulesResponseSchema.parse(
		await api.ok("GET", `/api/servers/${server.id}/schedules`)
	);
	expect(schedules).toHaveLength(1);
	expect(schedules[0]).toMatchObject({
		cron: "0 5 * * *",
		name: "Daily restart",
	});
	expect(schedules[0]?.nextRunAt).toBeTruthy();
	// Warnings 15/5/1 min, save, restart.
	expect(schedules[0]?.steps.at(-1)).toMatchObject({
		action: "restart",
		type: "power",
	});
});
