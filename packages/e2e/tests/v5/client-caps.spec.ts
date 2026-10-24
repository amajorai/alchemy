import {
	CLIENT_CAPABILITIES_HEADER,
	CLIENT_CAPABILITIES_QUERY,
	formatClientCapabilities,
} from "@alchemy/shared/api";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";

import { test } from "../../src/fixtures";
import { createServer, deleteServer } from "../../src/lib/servers";
import { API_URL } from "../../src/stack/config";

const InitFrameSchema = z.looseObject({
	server: z.looseObject({ planId: z.string() }),
	type: z.literal("init"),
});

/** Open the server socket from the web origin (session cookie) and return the init frame's planId. */
function initPlanId(page: Page, url: string): Promise<string> {
	return page
		.evaluate(
			(socketUrl) =>
				new Promise<string>((resolve, reject) => {
					const ws = new WebSocket(socketUrl);
					const timer = setTimeout(() => {
						ws.close();
						reject(new Error("no init frame within 15s"));
					}, 15_000);
					ws.onmessage = (event) => {
						const frame = JSON.parse(String(event.data)) as {
							server?: { planId?: string };
							type?: string;
						};
						if (frame.type === "init") {
							clearTimeout(timer);
							ws.close();
							resolve(JSON.stringify(frame));
						}
					};
					ws.onerror = () => {
						clearTimeout(timer);
						reject(new Error("socket error"));
					};
				}),
			url
		)
		.then((raw) => InitFrameSchema.parse(JSON.parse(raw)).server.planId);
}

test("pre-v5 clients never see the colossus plan id (WS and REST)", async ({
	account: _account,
	api,
	page,
}) => {
	const server = await createServer(api, {
		name: "e2e-big-plan",
		planId: "colossus",
	});
	expect(server.planId).toBe("colossus");

	await test.step("REST without the capabilities header maps to titan", async () => {
		const legacy = await api.call<{
			pendingPlanId: string | null;
			planId: string;
		}>("GET", `/api/servers/${server.id}`, undefined, {
			[CLIENT_CAPABILITIES_HEADER]: "",
		});
		expect(legacy.status).toBe(200);
		expect(legacy.json.planId).toBe("titan");
		const current = await api.server(server.id);
		expect(current?.planId).toBe("colossus");
	});

	await test.step("WebSocket without ?caps= maps to titan, with plans-v5 keeps colossus", async () => {
		await page.goto("/dashboard");
		const base = `${API_URL.replace("http", "ws")}/api/servers/${server.id}/ws`;
		expect(await initPlanId(page, base)).toBe("titan");
		expect(
			await initPlanId(
				page,
				`${base}?${CLIENT_CAPABILITIES_QUERY}=${formatClientCapabilities()}`
			)
		).toBe("colossus");
	});

	await deleteServer(api, server.id);
});
