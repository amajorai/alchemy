import { expect } from "@playwright/test";

import { test } from "../../src/fixtures";
import type { Api } from "../../src/lib/api";
import {
	isGone,
	isHibernated,
	isRunning,
	waitForServer,
} from "../../src/lib/servers";

async function writeNotes(api: Api, id: string, content: string) {
	await api.ok("PUT", `/api/servers/${id}/files/content`, {
		content,
		path: "notes.txt",
	});
}

async function readNotes(api: Api, id: string): Promise<string> {
	const response = await api.get<string>(
		`/api/servers/${id}/files/download?path=notes.txt`
	);
	return String(response.json);
}

test("settings: MOTD applies, restarts and lands in server.properties", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	await page.goto(`${serverUrl}/settings`);
	const motd = page.getByLabel(/Message of the day/);
	await motd.fill("E2E MOTD works");
	await page
		.locator("form")
		.filter({ has: motd })
		.getByRole("button", { name: /Apply & restart/ })
		.first()
		.click();
	await expect(page.getByText(/Saved/).first()).toBeVisible();
	await waitForServer(
		api,
		server.id,
		(s) => isRunning(s) && s?.variables.MOTD === "E2E MOTD works",
		"running with the new MOTD"
	);
	// Like itzg's image, the fake game rewrites server.properties from the variables.
	await expect
		.poll(
			async () =>
				String(
					(
						await api.get(
							`/api/servers/${server.id}/files/download?path=server.properties`
						)
					).json
				),
			{ message: "server.properties carries the MOTD" }
		)
		.toContain("motd=E2E MOTD works");
});

test("backups: create, then restore brings the files back", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	const backupName = `e2e-backup-${Date.now() % 100_000}`;
	await page.goto(`${serverUrl}/backups`);
	await writeNotes(api, server.id, "STATE AT BACKUP TIME");
	await page.getByLabel("Backup name").fill(backupName);
	await page.getByRole("button", { name: /Create backup/ }).click();
	const row = page.getByRole("row", { name: new RegExp(backupName) });
	await expect(row.getByText(/ready/i)).toBeVisible({ timeout: 60_000 });

	await writeNotes(api, server.id, "CHANGED AFTER BACKUP");
	await row.getByRole("button", { name: /Restore/ }).click();
	await page.getByRole("button", { name: /Restore & restart/ }).click();
	await expect(page.getByText(/Restoring/).first()).toBeVisible();
	await waitForServer(api, server.id, isRunning, "running after restore");
	await expect
		.poll(() => readNotes(api, server.id), {
			message: "notes.txt restored",
			timeout: 60_000,
		})
		.toBe("STATE AT BACKUP TIME");
});

test("power: hibernate from the menu, wake keeps the files", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	await writeNotes(api, server.id, "survives hibernation");
	await page.goto(serverUrl);
	await page.getByRole("button", { name: "More power actions" }).click();
	await page.getByRole("menuitem", { name: /Hibernate/ }).click();
	await page
		.getByRole("alertdialog")
		.getByRole("button", { name: "Hibernate" })
		.click();
	await waitForServer(api, server.id, isHibernated, "hibernated");
	const wake = page.getByRole("button", { name: /Wake server/ });
	await expect(wake).toBeVisible({ timeout: 30_000 });
	await wake.click();
	await waitForServer(api, server.id, isRunning, "running after wake");
	await expect(page.getByText(/Running/).first()).toBeVisible({
		timeout: 30_000,
	});
	expect(await readNotes(api, server.id)).toBe("survives hibernation");
});

test("delete from settings removes the server from the dashboard", async ({
	api,
	page,
	server,
	serverUrl,
}) => {
	await page.goto(`${serverUrl}/settings`);
	await page.getByRole("button", { name: /^Delete$/ }).click();
	const dialog = page.getByRole("alertdialog");
	await dialog.getByRole("textbox").fill(server.name);
	await dialog.getByRole("button", { name: /Delete server/ }).click();
	await page.waitForURL(/\/dashboard/);
	await waitForServer(api, server.id, isGone, "deleted");
	await page.reload();
	await expect(page.getByText(server.name)).toHaveCount(0);
});
