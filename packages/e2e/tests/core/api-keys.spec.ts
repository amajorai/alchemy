import { type APIRequestContext, expect } from "@playwright/test";
import { z } from "zod";

import { test } from "../../src/fixtures";
import { createServer } from "../../src/lib/servers";
import { API_URL, WEB_URL } from "../../src/stack/config";

const ServerListSchema = z.object({
	servers: z.array(z.object({ id: z.string() })),
});

function withKey(request: APIRequestContext, key: string) {
	return (method: string, path: string, data?: unknown) =>
		request.fetch(`${API_URL}${path}`, {
			data,
			failOnStatusCode: false,
			headers: { Authorization: `Bearer ${key}` },
			method,
		});
}

test("API keys: create scoped in the UI, enforce scope, revoke", async ({
	api,
	page,
	playwright,
	server,
}) => {
	// A second server the key must not see.
	const other = await createServer(api, { name: "e2e-out-of-scope" });

	let key = "";
	await test.step("create a key scoped to one server (shown once)", async () => {
		await page.goto(`${WEB_URL}/account/api-keys`);
		await page.getByRole("button", { name: "Create key" }).first().click();
		const dialog = page.getByRole("dialog");
		await dialog.getByLabel("Name", { exact: true }).fill("e2e bot");
		await dialog
			.getByRole("checkbox", {
				name: "All servers, including ones added later",
			})
			.click();
		await dialog
			.getByRole("checkbox", { exact: true, name: server.name })
			.click();
		await dialog.getByRole("button", { name: "Create key" }).click();
		const shown = page
			.getByRole("dialog")
			.filter({ hasText: "Copy your new key" });
		key = (await shown.locator("code").first().innerText()).trim();
		expect(key.startsWith("agc_")).toBe(true);
		await shown.getByRole("button", { name: "Done" }).click();
		await expect(page.getByText("e2e bot").first()).toBeVisible();
	});

	// A bare request context: no session cookie, only the bearer key.
	const bare = await playwright.request.newContext();
	const call = withKey(bare, key);

	await test.step("the key sees only its server and only its permissions", async () => {
		const list = ServerListSchema.parse(
			await (await call("GET", "/api/servers")).json()
		);
		const ids = list.servers.map((s) => s.id);
		expect(ids).toContain(server.id);
		expect(ids).not.toContain(other.id);
		expect([403, 404]).toContain(
			(await call("GET", `/api/servers/${other.id}`)).status()
		);
		expect(
			(await call("GET", `/api/servers/${server.id}/files?path=`)).status()
		).toBe(200);
		expect(
			(
				await call("POST", `/api/servers/${server.id}/power`, {
					action: "restart",
				})
			).status()
		).toBe(403);
		expect([401, 403]).toContain(
			(await call("GET", "/api/account/api-keys")).status()
		);
	});

	await test.step("revoke in the UI: the key stops working", async () => {
		await page.getByRole("button", { name: "Revoke e2e bot" }).click();
		await page.getByRole("button", { name: "Revoke key" }).click();
		await expect(page.getByText("Revoked e2e bot").first()).toBeVisible();
		expect((await call("GET", "/api/servers")).status()).toBe(401);
	});

	await bare.dispose();
	await api.delete(`/api/servers/${other.id}`);
});

test("the OpenAPI document is public", async ({ playwright }) => {
	const bare = await playwright.request.newContext();
	const response = await bare.get(`${API_URL}/api/openapi.json`);
	expect(response.status()).toBe(200);
	const doc = z
		.object({ openapi: z.string(), paths: z.record(z.string(), z.unknown()) })
		.parse(await response.json());
	expect(doc.openapi.startsWith("3.")).toBe(true);
	expect(Object.keys(doc.paths)).toEqual(
		expect.arrayContaining(["/api/ws-ticket", "/api/servers/{id}/worlds"])
	);
	await bare.dispose();
});
