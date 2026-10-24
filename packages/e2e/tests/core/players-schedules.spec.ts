import { expect } from "@playwright/test";
import { z } from "zod";

import { test } from "../../src/fixtures";
import { expectTerminal, sendConsoleCommand } from "../../src/lib/terminal";

const SchedulesSchema = z.object({
	schedules: z.array(
		z.object({
			lastRun: z
				.object({ startedAt: z.string(), status: z.string() })
				.nullable()
				.optional(),
			name: z.string(),
		})
	),
});

test("players: the list follows joins, op and kick reach the console", async ({
	page,
	serverUrl,
}) => {
	await page.goto(`${serverUrl}/console`);
	await expectTerminal(page, /Done \(/);
	await sendConsoleCommand(page, "join Steve");
	await sendConsoleCommand(page, "join Alex");
	await expectTerminal(page, /Alex joined the game/);

	await page.goto(`${serverUrl}/players`);
	await expect(page.getByRole("cell", { name: /Steve/ }).first()).toBeVisible({
		timeout: 30_000,
	});
	await expect(page.getByRole("cell", { name: /Alex/ }).first()).toBeVisible();

	await page.getByRole("button", { name: "Actions for Steve" }).click();
	await page.getByRole("menuitem", { name: "Make operator" }).click();

	await page.getByRole("button", { name: "Actions for Alex" }).click();
	await page.getByRole("menuitem", { name: "Kick" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Reason (optional)").fill("e2e kick");
	await dialog.getByRole("button", { name: "Kick" }).click();
	await expect(page.getByRole("cell", { name: /Alex/ })).toHaveCount(0, {
		timeout: 30_000,
	});

	await page.goto(`${serverUrl}/console`);
	await expectTerminal(page, /Made Steve a server operator/);
	await expectTerminal(page, /Kicked Alex: e2e kick/);
});

test("schedules: 5-minute minimum, create, run now, delete", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	const marker = `scheduled-${Date.now() % 1_000_000}`;
	await page.goto(`${serverUrl}/schedules`);
	await page
		.getByRole("button", { name: /New schedule/ })
		.first()
		.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByLabel("Name").fill("E2E say");
	const cron = dialog.getByLabel("Cron expression");

	await test.step("an every-minute cron is refused", async () => {
		await cron.fill("* * * * *");
		await dialog.getByRole("button", { name: "Create schedule" }).click();
		await expect(
			page.getByText(/at most every 5 minutes/).first()
		).toBeVisible();
	});

	await test.step("create a one-step schedule", async () => {
		await cron.fill("0 4 * * *");
		// The default template has three steps; keep only the console command.
		await dialog.getByRole("button", { name: "Remove step 3" }).click();
		await dialog.getByRole("button", { name: "Remove step 2" }).click();
		await dialog.getByLabel("Console command").fill(`say ${marker}`);
		await dialog.getByRole("button", { name: "Create schedule" }).click();
		await expect(page.getByText("E2E say").first()).toBeVisible();
	});

	await test.step("run now executes the steps", async () => {
		await page
			.getByRole("button", { name: /Run now/ })
			.first()
			.click();
		await expect
			.poll(
				async () => {
					const list = SchedulesSchema.parse(
						await api.ok("GET", `/api/servers/${server.id}/schedules`)
					);
					return list.schedules.find((s) => s.name === "E2E say")?.lastRun
						?.status;
				},
				{ message: "the run succeeded", timeout: 30_000 }
			)
			.toBe("succeeded");
		await page.goto(`${serverUrl}/console`);
		await expectTerminal(page, new RegExp(marker));
	});

	await test.step("delete", async () => {
		await page.goto(`${serverUrl}/schedules`);
		await page.getByRole("button", { name: "Delete E2E say" }).click();
		await page
			.getByRole("alertdialog")
			.getByRole("button", { name: "Delete" })
			.click();
		await expect(page.getByText("No schedules yet")).toBeVisible();
		const list = SchedulesSchema.parse(
			await api.ok("GET", `/api/servers/${server.id}/schedules`)
		);
		expect(list.schedules).toHaveLength(0);
	});
});
