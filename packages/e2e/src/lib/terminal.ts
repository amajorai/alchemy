import { expect, type Page } from "@playwright/test";

const TERMINAL_TIMEOUT_MS = 30_000;

/** Text rendered by the xterm.js console (rows, else its accessibility tree). */
export function terminalText(page: Page): Promise<string> {
	return page.evaluate(() => {
		const rows = document.querySelector(".xterm-rows");
		if (rows) {
			return rows.textContent ?? "";
		}
		const tree = document.querySelector(".xterm-accessibility-tree");
		return tree?.textContent ?? "";
	});
}

export async function expectTerminal(
	page: Page,
	pattern: RegExp,
	timeout = TERMINAL_TIMEOUT_MS
): Promise<void> {
	await expect
		.poll(() => terminalText(page), {
			message: `console shows ${pattern}`,
			timeout,
		})
		.toMatch(pattern);
}

/** Type a command into the console input and submit it. */
export async function sendConsoleCommand(
	page: Page,
	command: string
): Promise<void> {
	const input = page.getByLabel("Console command");
	await input.fill(command);
	await input.press("Enter");
}
