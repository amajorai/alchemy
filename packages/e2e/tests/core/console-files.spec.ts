import { readFile, writeFile } from "node:fs/promises";

import { expect, type Page } from "@playwright/test";

import { test } from "../../src/fixtures";
import { expectTerminal, sendConsoleCommand } from "../../src/lib/terminal";

async function rowAction(page: Page, name: string, action: string) {
	const row = page.getByRole("row", { name: new RegExp(name) }).first();
	await row.getByLabel(`Actions for ${name}`).click();
	await page.getByRole("menuitem", { name: action }).click();
}

test("console streams the game and runs commands", async ({
	page,
	serverUrl,
}) => {
	await page.goto(`${serverUrl}/console`);
	await expectTerminal(page, /Done \(/);
	await sendConsoleCommand(page, "list");
	await expectTerminal(page, /players online/i);
	await sendConsoleCommand(page, "say hello from e2e");
	await expectTerminal(page, /hello from e2e/);
});

test("file manager: folder, editor save, upload, rename, download, delete", async ({
	api,
	page,
	server,
	serverUrl,
}, testInfo) => {
	await page.goto(`${serverUrl}/files`);
	await expect(page.getByText("server.properties").first()).toBeVisible({
		timeout: 30_000,
	});

	await test.step("new folder", async () => {
		await page.getByRole("button", { name: /^New/ }).click();
		await page.getByRole("menuitem", { name: "New folder" }).click();
		await page.getByRole("dialog").getByRole("textbox").fill("e2e-folder");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Create" })
			.click();
		await expect(
			page.getByRole("row", { name: /e2e-folder/ }).first()
		).toBeVisible();
	});

	await test.step("new file, edit and save in the editor", async () => {
		await page.getByRole("button", { name: /^New/ }).click();
		await page.getByRole("menuitem", { name: "New file" }).click();
		await page.getByRole("dialog").getByRole("textbox").fill("notes.txt");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Create" })
			.click();
		const editor = page.locator(".monaco-editor").first();
		const row = page.getByRole("row", { name: /notes\.txt/ }).first();
		// Depending on the build the editor opens directly or the new row shows first.
		await expect(editor.or(row)).toBeVisible({ timeout: 30_000 });
		if (!(await editor.isVisible())) {
			await row.getByText("notes.txt").click();
		}
		await expect(editor).toBeVisible({ timeout: 30_000 });
		await page.locator(".monaco-editor .view-lines").first().click();
		await page.keyboard.type("hello from e2e\nsecond line");
		await page.getByRole("button", { name: /^Save/ }).click();
		// The success toast, not /saved/i: that also matches the "Unsaved"
		// badge, and leaving while it shows opens the discard dialog.
		await expect(page.getByText("Saved notes.txt").first()).toBeVisible();
		await expect(page.getByText("Unsaved", { exact: true })).toHaveCount(0);
		await page.getByLabel("Back to files").click();
		await expect
			.poll(
				async () =>
					(
						await api.get<string>(
							`/api/servers/${server.id}/files/download?path=notes.txt`
						)
					).json,
				{ message: "notes.txt persisted on the server" }
			)
			.toContain("hello from e2e");
	});

	await test.step("upload a file", async () => {
		const uploadPath = testInfo.outputPath("upload-me.txt");
		await writeFile(uploadPath, "uploaded by playwright\n");
		await page.getByRole("button", { name: /^Upload/ }).click();
		const chooser = page.waitForEvent("filechooser");
		await page.getByRole("menuitem", { name: "Files" }).click();
		await (await chooser).setFiles(uploadPath);
		await expect(
			page.getByRole("row", { name: /upload-me\.txt/ }).first()
		).toBeVisible({ timeout: 30_000 });
	});

	await test.step("rename", async () => {
		await rowAction(page, "upload-me.txt", "Rename…");
		await page.getByRole("dialog").getByRole("textbox").fill("renamed.txt");
		await page
			.getByRole("dialog")
			.getByRole("button", { name: /Rename/ })
			.click();
		await expect(
			page.getByRole("row", { name: /renamed\.txt/ }).first()
		).toBeVisible();
	});

	await test.step("download", async () => {
		const download = page.waitForEvent("download");
		await rowAction(page, "renamed.txt", "Download");
		const path = await (await download).path();
		expect(await readFile(path, "utf8")).toContain("uploaded by playwright");
	});

	await test.step("delete", async () => {
		await rowAction(page, "renamed.txt", "Delete");
		await page
			.getByRole("alertdialog")
			.or(page.getByRole("dialog"))
			.getByRole("button", { name: /Delete/ })
			.click();
		await expect(page.getByRole("row", { name: /renamed\.txt/ })).toHaveCount(
			0
		);
	});
});
