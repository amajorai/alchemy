import { readFile } from "node:fs/promises";

import {
	AccountAuditResponseSchema,
	AUDIT_CSV_COLUMNS,
} from "@alchemy/shared/account-security";
import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import {
	disableTwoFactor,
	enableTwoFactor,
	listSessions,
} from "../../src/lib/account-security";
import { signIn } from "../../src/lib/accounts";
import { Api } from "../../src/lib/api";

/** The web lane put the page under Account (the plan said `/settings/audit`). */
const AUDIT_PAGE = "/account/audit";
const CSV_FILENAME = /^alchemy-audit-\d{4}-\d{2}-\d{2}\.csv$/;
const CSV_HEADER = AUDIT_CSV_COLUMNS.join(",");
const EXPECTED_TYPES = [
	"account.two_factor_enabled",
	"account.two_factor_disabled",
	"account.sign_in",
	"account.session_revoked",
];

test("audit log: 2FA and session events, JSON and CSV, with IP and user agent", async ({
	account,
	api,
	page,
	playwright,
}) => {
	await test.step("produce account events", async () => {
		await enableTwoFactor(api, account);
		await disableTwoFactor(api, account);
		const otherRequest = await playwright.request.newContext();
		await signIn(new Api(otherRequest), account);
		const other = (await listSessions(api)).find((session) => !session.current);
		await api.ok("DELETE", `/api/account/sessions/${other?.id}`);
		await otherRequest.dispose();
	});

	await test.step("the JSON log lists them newest first with IP and UA", async () => {
		const { entries } = AccountAuditResponseSchema.parse(
			await api.ok("GET", "/api/account/audit?limit=100")
		);
		const types = entries.map((entry) => entry.type);
		expect(types).toEqual(expect.arrayContaining(EXPECTED_TYPES));
		const times = entries.map((entry) => Date.parse(entry.createdAt));
		expect([...times].sort((a, b) => b - a)).toEqual(times);
		const enabled = entries.find(
			(entry) => entry.type === "account.two_factor_enabled"
		);
		expect(enabled?.serverId).toBeNull();
		expect(enabled?.ip).toBe(api.clientIp);
		expect(enabled?.userAgent ?? "").not.toBe("");
	});

	await test.step("the CSV export has the contract header and an attachment name", async () => {
		const response = await api.raw("/api/account/audit?format=csv");
		expect(response.status()).toBe(200);
		expect(response.headers()["content-type"]).toContain("text/csv");
		const disposition = response.headers()["content-disposition"];
		expect(disposition).toContain("attachment");
		expect(disposition).toMatch(
			/filename="alchemy-audit-\d{4}-\d{2}-\d{2}\.csv"/
		);
		const body = await response.text();
		const [header, ...rows] = body.split("\r\n");
		expect(header).toBe(CSV_HEADER);
		expect(rows.join("\n")).toContain("account.two_factor_enabled");
	});

	await test.step("the audit page downloads the same CSV", async () => {
		await page.goto(AUDIT_PAGE);
		await expect(
			page
				.getByText("account.two_factor_enabled")
				.or(page.getByText(/two-factor/i))
				.first()
		).toBeVisible();
		const download = page.waitForEvent("download");
		await page
			.getByRole("button", { name: "Download CSV" })
			.or(page.getByRole("link", { name: "Download CSV" }))
			.first()
			.click();
		const file = await download;
		expect(file.suggestedFilename()).toMatch(CSV_FILENAME);
		const text = await readFile(await file.path(), "utf8");
		expect(text.split("\r\n")[0]).toBe(CSV_HEADER);
	});
});
