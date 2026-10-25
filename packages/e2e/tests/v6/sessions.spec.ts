import { RevokeOtherSessionsResponseSchema } from "@alchemy/shared/account-security";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import { listSessions } from "../../src/lib/account-security";
import {
	freshSession,
	newAccount,
	signIn,
	signUp,
} from "../../src/lib/accounts";
import { Api } from "../../src/lib/api";

test("sessions: list both browsers, revoke the other one, it is signed out", async ({
	account,
	api,
	browser,
	page,
}) => {
	const other = await browser.newContext();
	const otherApi = new Api(other.request);
	await signIn(otherApi, account);

	const sessions =
		await test.step("both sessions are listed, the caller's marked current", async () => {
			const listed = await listSessions(api);
			expect(listed).toHaveLength(2);
			expect(listed.filter((session) => session.current)).toHaveLength(1);
			for (const session of listed) {
				expect(session.device.length).toBeGreaterThan(0);
				expect(JSON.stringify(session)).not.toMatch(/token/i);
			}
			return listed;
		});
	const otherSession = sessions.find((session) => !session.current);
	expect(otherSession).toBeDefined();

	await test.step("the second browser sees its own session as current", async () => {
		const theirs = await listSessions(otherApi);
		expect(theirs.find((session) => session.current)?.id).toBe(
			otherSession?.id
		);
	});

	await test.step("revoke the other session from the first browser's sessions card", async () => {
		await page.goto("/account/security");
		const list = page.getByRole("list", { name: "Signed-in sessions" });
		await expect(list.getByRole("listitem")).toHaveCount(2);
		await expect(list.getByText("This device")).toHaveCount(1);
		await list
			.getByRole("listitem")
			.filter({ hasNotText: "This device" })
			.getByRole("button", { name: /^Revoke session on / })
			.click();
		await expect(list.getByRole("listitem")).toHaveCount(1);
	});

	await test.step("the second browser is signed out", async () => {
		expect(await freshSession(otherApi)).toBeNull();
		const afterwards = await otherApi.get("/api/account/sessions");
		expect(afterwards.status).toBe(401);
		const mine = await listSessions(api);
		expect(mine.map((session) => session.id)).not.toContain(otherSession?.id);
	});
	await other.close();
});

test("sessions: a foreign id is 404, and revoke-others keeps only the caller", async ({
	account,
	api,
	playwright,
}) => {
	const strangerRequest = await playwright.request.newContext();
	const stranger = new Api(strangerRequest);
	await signUp(stranger, newAccount("v6-stranger"));
	const [strangerSession] = await listSessions(stranger);
	expect(strangerSession).toBeDefined();
	const foreign = await api.delete(
		`/api/account/sessions/${strangerSession?.id}`
	);
	expect(foreign.status).toBe(404);
	expect(await freshSession(stranger)).not.toBeNull();

	const extra: Api[] = [];
	for (const _ of [1, 2]) {
		const context = await playwright.request.newContext();
		const client = new Api(context);
		await signIn(client, account);
		extra.push(client);
	}
	expect(await listSessions(api)).toHaveLength(3);
	const result = RevokeOtherSessionsResponseSchema.parse(
		await api.ok("POST", "/api/account/sessions/revoke-others", {})
	);
	expect(result.revoked).toBe(2);
	const left = await listSessions(api);
	expect(left).toHaveLength(1);
	expect(left[0]?.current).toBe(true);
	for (const client of extra) {
		expect(await freshSession(client)).toBeNull();
		await client.request.dispose();
	}
	await strangerRequest.dispose();
});
