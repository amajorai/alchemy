import type { GameServerDto } from "@alchemy/shared/api";
import { test as base, type Page } from "@playwright/test";

import { type Account, newAccount, signUp } from "./lib/accounts";
import { Api } from "./lib/api";
import {
	createServer,
	deleteServer,
	isRunning,
	waitForServer,
} from "./lib/servers";
import { WEB_URL } from "./stack/config";

export interface E2eFixtures {
	/** A fresh, verified, signed-in account in the test's browser context. */
	account: Account;
	/** JSON API client sharing the browser context's cookies. */
	api: Api;
	/** A running Minecraft (fake game) server owned by `account`, deleted afterwards. */
	server: GameServerDto;
	/** `${WEB_URL}/servers/<server id>`. */
	serverUrl: string;
}

function attachDiagnostics(page: Page): string[] {
	const problems: string[] = [];
	page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() === "error") {
			problems.push(`console: ${message.text().slice(0, 400)}`);
		}
	});
	return problems;
}

/**
 * Each test seeds its own data: no state is passed between specs. Browser
 * errors are attached to the report of a failing test.
 */
export const test = base.extend<E2eFixtures>({
	account: async ({ api }, use, testInfo) => {
		const account = newAccount(testInfo.project.name);
		await signUp(api, account);
		await use(account);
	},
	api: async ({ context }, use) => {
		await use(new Api(context.request));
	},
	page: async ({ page }, use, testInfo) => {
		const problems = attachDiagnostics(page);
		await use(page);
		if (testInfo.status !== testInfo.expectedStatus && problems.length > 0) {
			await testInfo.attach("browser-errors", {
				body: problems.join("\n"),
				contentType: "text/plain",
			});
		}
	},
	server: async ({ account: _account, api }, use) => {
		const created = await createServer(api);
		const running = await waitForServer(api, created.id, isRunning, "running");
		await use(running ?? created);
		await deleteServer(api, created.id);
	},
	serverUrl: async ({ server }, use) => {
		await use(`${WEB_URL}/servers/${server.id}`);
	},
});
