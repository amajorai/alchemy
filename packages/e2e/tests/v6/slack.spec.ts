import { randomBytes } from "node:crypto";

import { NotificationChannelsResponseSchema } from "@alchemy/shared/api";
import { maskNotificationTarget } from "@alchemy/shared/notifications";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";

/**
 * F1 Slack channels. The e2e private-hosts seam (NOTIFY_ALLOW_PRIVATE_HOSTS)
 * lets webhook and (v6) Slack channels target any plain http(s) URL, so the
 * "only hooks.slack.com" rule is covered by the server's unit tests (seam
 * off), not here. This spec covers creation, the masked preview and the
 * refusal of a non-URL target, and never presses "Send test" (the target is
 * a real-looking Slack URL). Delivery is covered by the server's unit tests
 * with a fake fetch.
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

	await test.step("a target that is not an http(s) URL is refused for a Slack channel", async () => {
		const refused = await api.post(`/api/servers/${server.id}/notifications`, {
			events: ["server.crashed"],
			kind: "slack",
			target: "ftp://hooks.slack.com/services/T0/B0/x",
		});
		expect(refused.status).toBe(400);
	});
});
