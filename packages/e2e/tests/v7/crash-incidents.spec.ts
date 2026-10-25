import {
	CrashIncidentsResponseSchema,
	explainCrashPrompt,
} from "@alchemy/shared/crashes";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import {
	assistantConfigured,
	control,
	killGame,
	runCommand,
	waitForConsoleLine,
} from "../../src/lib/v7";

/**
 * v7 P1: a crash with a known cause. The fake game echoes `say` text, so an
 * OutOfMemoryError line lands in the console ring before the process is
 * killed; the control plane matches the `out-of-memory` signature from the
 * console tail.
 */
const OOM_LINE = "java.lang.OutOfMemoryError: Java heap space";
const INCIDENT_TIMEOUT_MS = 60_000;

test("crash incident: banner with cause and action, Crashes list, explain", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	await runCommand(api, server.id, `say ${OOM_LINE}`);
	await waitForConsoleLine(api, server.id, OOM_LINE);
	await killGame(api, server.id);

	let incidentId = "";
	await test.step("the control plane stores the incident with its signature", async () => {
		await expect
			.poll(
				async () => {
					const { incidents } = CrashIncidentsResponseSchema.parse(
						await api.ok("GET", `/api/servers/${server.id}/crashes`)
					);
					const [latest] = incidents;
					incidentId = latest?.id ?? "";
					return latest?.signatures.map((match) => match.id) ?? [];
				},
				{ message: "a crash incident", timeout: INCIDENT_TIMEOUT_MS }
			)
			.toContain("out-of-memory");
		const dto = await api.server(server.id);
		expect(dto?.lastCrash?.id).toBe(incidentId);
		expect(dto?.lastCrash?.titles).toContain("Out of memory");
	});

	const banner = page
		.getByRole("status")
		.filter({ hasText: /^(Crashed|Crash loop) .*: Out of memory/ });

	await test.step("the console tab shows the banner with the plan action", async () => {
		await page.goto(`${serverUrl}/console`);
		await expect(banner).toBeVisible();
		await expect(control(banner, "Change plan")).toBeVisible();
	});

	await test.step("View details opens the Crashes list on the Activity tab", async () => {
		await control(banner, "View details").click();
		await expect(page).toHaveURL(/\/activity#crashes$/);
		const card = page.locator("#crashes");
		await expect(card.getByText("Out of memory").first()).toBeVisible();
		await card
			.getByRole("button", { name: /Console output/ })
			.first()
			.click();
		await expect(card.getByText(OOM_LINE).first()).toBeVisible();
	});

	await test.step("Explain with assistant (only when the AI is configured)", async () => {
		const explain = page
			.locator("#crashes")
			.getByRole("link", { name: /Explain with assistant/ })
			.or(
				page
					.locator("#crashes")
					.getByRole("button", { name: /Explain with assistant/ })
			);
		if (!(await assistantConfigured(api))) {
			await expect(explain).toHaveCount(0);
			return;
		}
		await explain.first().click();
		await expect(page).toHaveURL(/\/assistant\?prompt=/);
		const url = new URL(page.url());
		expect(url.searchParams.get("prompt")).toBe(explainCrashPrompt(incidentId));
	});

	await test.step("dismissing hides the banner for this incident", async () => {
		await page.goto(`${serverUrl}/console`);
		await expect(banner).toBeVisible();
		await page.getByRole("button", { name: "Dismiss crash notice" }).click();
		await expect(banner).toHaveCount(0);
		await page.reload();
		await expect(page.getByLabel("Console command")).toBeVisible();
		await expect(banner).toHaveCount(0);
	});
});
