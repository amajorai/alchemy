import { randomBytes } from "node:crypto";

import { NotificationChannelsResponseSchema } from "@alchemy/shared/api";
import { maskNotificationTarget } from "@alchemy/shared/notifications";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";

/**
 * F1 Slack channels. The e2e private-hosts seam (NOTIFY_ALLOW_PRIVATE_HOSTS)
 * only lets *webhook* channels target the stack's local receiver; a Slack
 * channel must be a real `hooks.slack.com` URL. So this spec covers
 * creation, validation and the masked preview, and never presses
 * "Send test" (that would call Slack). Delivery itself is covered by the
 * server's unit tests with a fake fetch.
 */

function slackUrl(): string {
	const id = randomBytes(5).toString("hex").toUpperCase();
	return `https://hooks.slack.com/services/T${id}/B${id}/${randomBytes(12).toString("hex")}`;
}

test("Slack: create a channel in the UI; only the masked origin is ever shown", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	const target = slackUrl();
	const preview = maskNotificationTarget("slack", target);
	expect(preview).toBe("https://hooks.slack.com/••••");

	await test.step("Slack is offered (no 'coming soon') and the channel is created", async () => {
		await page.goto(`${serverUrl}/settings`);
		await expect(page.getByText(/coming soon/i)).toHaveCount(0);
		await page.getByRole("button", { name: "Add channel" }).first().click();
		const dialog = page.getByRole("dialog");
		await dialog.getByText("Slack", { exact: true }).click();
		const url = dialog.getByLabel("Webhook URL");
		await expect(url).toHaveAttribute("placeholder", /hooks\.slack\.com/);
		await url.fill(target);
		await dialog.getByLabel(/Label/).fill("e2e slack");
		await dialog.getByRole("button", { name: "Add channel" }).click();
		await expect(dialog).toBeHidden();
		await expect(page.getByText("e2e slack").first()).toBeVisible();
		await expect(page.getByText(`Slack · ${preview}`).first()).toBeVisible();
		await expect(page.getByText(target)).toHaveCount(0);
	});

	await test.step("the API stores a Slack channel and returns only the preview", async () => {
		const response = NotificationChannelsResponseSchema.parse(
			await api.ok("GET", `/api/servers/${server.id}/notifications`)
		);
		const channel = response.channels.find((c) => c.name === "e2e slack");
		expect(channel?.kind).toBe("slack");
		expect(channel?.targetPreview).toBe(preview);
		expect(JSON.stringify(response)).not.toContain(target);
	});

	await test.step("a non-Slack URL is refused for a Slack channel", async () => {
		const refused = await api.post(`/api/servers/${server.id}/notifications`, {
			events: ["server.crashed"],
			kind: "slack",
			target: "https://example.com/services/T0/B0/x",
		});
		expect(refused.status).toBe(400);
	});
});
