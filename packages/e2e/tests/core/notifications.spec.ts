import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
	EVENT_HEADER,
	NotificationPayloadSchema,
	parseSignatureHeader,
	SIGNATURE_HEADER,
	signaturePayload,
	WEBHOOK_SECRET_PREFIX,
} from "@alchemy/shared/notifications";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";

import { test } from "../../src/fixtures";
import { HOOK_URL, MAIL_SINK_URL } from "../../src/stack/config";

const DeliveriesSchema = z.array(
	z.object({
		body: z.string(),
		headers: z.record(z.string(), z.string()),
		path: z.string(),
	})
);
type Delivery = z.infer<typeof DeliveriesSchema>[number];

const AgentSeamSchema = z.object({ gamePidFile: z.string().nullable() });

async function deliveriesTo(path: string): Promise<Delivery[]> {
	const response = await fetch(`${MAIL_SINK_URL}/hooks`);
	return DeliveriesSchema.parse(await response.json()).filter(
		(delivery) => delivery.path === path
	);
}

function isTest(delivery: Delivery): boolean {
	return NotificationPayloadSchema.parse(JSON.parse(delivery.body)).test;
}

async function waitForDelivery(
	path: string,
	label: string,
	matches: (delivery: Delivery) => boolean
): Promise<Delivery> {
	let found: Delivery | undefined;
	await expect
		.poll(
			async () => {
				found = (await deliveriesTo(path)).find(matches);
				return Boolean(found);
			},
			{ message: `${label} delivered to ${path}`, timeout: 60_000 }
		)
		.toBe(true);
	return found as Delivery;
}

function verifies(secret: string, delivery: Delivery): boolean {
	const parsed = parseSignatureHeader(
		delivery.headers[SIGNATURE_HEADER.toLowerCase()] ?? ""
	);
	if (!parsed) {
		return false;
	}
	const expected = createHmac("sha256", secret)
		.update(signaturePayload(parsed.timestamp, delivery.body))
		.digest();
	return parsed.signatures.some((hex) => {
		const got = Buffer.from(hex, "hex");
		return got.length === expected.length && timingSafeEqual(got, expected);
	});
}

async function addWebhook(page: Page, url: string): Promise<string> {
	await page.getByRole("button", { name: "Add channel" }).first().click();
	const dialog = page.getByRole("dialog");
	await dialog.getByText("Webhook", { exact: true }).click();
	await dialog.getByLabel("HTTPS endpoint").fill(url);
	await dialog.getByLabel(/Label/).fill("e2e hook");
	await dialog.getByRole("button", { name: "Add channel" }).click();
	const secretDialog = page
		.getByRole("dialog")
		.filter({ hasText: "Save your signing secret" });
	const secret = (await secretDialog.locator("code").innerText()).trim();
	await secretDialog.getByRole("button", { name: "Done" }).click();
	await expect(page.getByText("e2e hook").first()).toBeVisible();
	return secret;
}

test("webhooks: signed test delivery, and a crash notification", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	const path = `/hooks/${randomUUID()}`;
	await page.goto(`${serverUrl}/settings`);
	const secret = await addWebhook(page, `${HOOK_URL}${path}`);
	expect(secret.startsWith(WEBHOOK_SECRET_PREFIX)).toBe(true);

	await test.step("Send test delivers a validly signed webhook", async () => {
		await page.getByRole("button", { name: "Send test" }).first().click();
		const delivery = await waitForDelivery(path, "a test", isTest);
		expect(verifies(secret, delivery)).toBe(true);
		expect(verifies(`${secret}x`, delivery)).toBe(false);
		const payload = NotificationPayloadSchema.parse(JSON.parse(delivery.body));
		expect(payload.test).toBe(true);
		expect(payload.server.id).toBe(server.id);
	});

	await test.step("killing the game process sends server.crashed", async () => {
		const seam = AgentSeamSchema.parse(
			await api.ok("GET", `/api/_test/servers/${server.id}/agent`)
		);
		expect(seam.gamePidFile, "local driver game pid file").toBeTruthy();
		const pid = Number(
			(await readFile(seam.gamePidFile as string, "utf8")).trim()
		);
		expect(Number.isInteger(pid) && pid > 1).toBe(true);
		process.kill(pid, "SIGKILL");
		const delivery = await waitForDelivery(
			path,
			"server.crashed",
			(candidate) =>
				!isTest(candidate) &&
				candidate.headers[EVENT_HEADER.toLowerCase()] === "server.crashed"
		);
		expect(verifies(secret, delivery)).toBe(true);
	});
});
