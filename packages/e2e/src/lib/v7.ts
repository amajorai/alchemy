import { readFile } from "node:fs/promises";

import { CatalogFeaturesSchema } from "@alchemy/shared/api";
import { expect, type Locator, type Page } from "@playwright/test";
import { z } from "zod";

import type { Api } from "./api";

/**
 * Helpers of the v7 specs (crash incidents, schedule templates, console
 * search/download, file search).
 */

const AgentSeamSchema = z.object({ gamePidFile: z.string().nullable() });
const LinesSchema = z.object({ lines: z.array(z.string()) });
const CatalogSchema = z.object({
	features: CatalogFeaturesSchema.partial().optional(),
});
const CONSOLE_TIMEOUT_MS = 30_000;

/**
 * A link-styled button (Base UI `Button` rendering a Next `Link`) or a
 * plain button with this accessible name.
 */
export function control(scope: Page | Locator, name: string | RegExp): Locator {
	return scope
		.getByRole("link", { name })
		.or(scope.getByRole("button", { name }))
		.first();
}

/** Run a console command through the API (no page needed). */
export async function runCommand(
	api: Api,
	serverId: string,
	command: string
): Promise<void> {
	await api.ok("POST", `/api/servers/${serverId}/command`, { command });
}

/** Wait until the server's console scrollback contains `text`. */
export async function waitForConsoleLine(
	api: Api,
	serverId: string,
	text: string
): Promise<void> {
	await expect
		.poll(
			async () => {
				const { lines } = LinesSchema.parse(
					await api.ok("GET", `/api/servers/${serverId}/console?lines=500`)
				);
				return lines.some((line) => line.includes(text));
			},
			{ message: `console contains ${text}`, timeout: CONSOLE_TIMEOUT_MS }
		)
		.toBe(true);
}

/**
 * Kill the local driver's game process (the `/api/_test` seam, as the core
 * crash-notification spec does): the agent reports `crashed`.
 */
export async function killGame(api: Api, serverId: string): Promise<void> {
	const seam = AgentSeamSchema.parse(
		await api.ok("GET", `/api/_test/servers/${serverId}/agent`)
	);
	expect(seam.gamePidFile, "local driver game pid file").toBeTruthy();
	const pid = Number(
		(await readFile(seam.gamePidFile as string, "utf8")).trim()
	);
	expect(Number.isInteger(pid) && pid > 1).toBe(true);
	process.kill(pid, "SIGKILL");
}

/** `features.assistant` of the public catalog (absent = assume available). */
export async function assistantConfigured(api: Api): Promise<boolean> {
	const catalog = CatalogSchema.parse(await api.ok("GET", "/api/catalog"));
	return catalog.features?.assistant !== false;
}
