import { defineConfig, devices } from "@playwright/test";

import { MAIL_SINK_URL, WEB_URL } from "./src/stack/config";

const CI = Boolean(process.env.CI);
const TEST_TIMEOUT_MS = 240_000;
const STACK_BOOT_TIMEOUT_MS = 600_000;

/**
 * Browser e2e suite (v5 B9/H12). `webServer` boots the whole stack
 * (src/stack/main.ts): mongod, mail sink, API with the local provisioner
 * driver, web app. Outside CI an already running stack (`bun run stack`) is
 * reused, so specs can be iterated quickly.
 *
 * Projects: `core` covers the v1-v4 journeys; `v5` covers the v5 features
 * (consent, EULA, waitlist, static IP, account export/deletion, client caps);
 * `v6` covers password reset, 2FA, sessions, the audit log, Slack channels,
 * the status page and the docs links; `v7` covers crash incidents (banner,
 * Crashes list, explain), schedule templates, console search and log
 * download, and file search.
 */
export default defineConfig({
	expect: { timeout: 15_000 },
	forbidOnly: CI,
	fullyParallel: true,
	outputDir: "test-results",
	projects: [
		{
			name: "core",
			testDir: "tests/core",
			use: {
				...devices["Desktop Chrome"],
				viewport: { height: 900, width: 1440 },
			},
		},
		{
			name: "v5",
			testDir: "tests/v5",
			use: {
				...devices["Desktop Chrome"],
				viewport: { height: 900, width: 1440 },
			},
		},
		{
			name: "v6",
			testDir: "tests/v6",
			use: {
				...devices["Desktop Chrome"],
				viewport: { height: 900, width: 1440 },
			},
		},
		{
			name: "v7",
			testDir: "tests/v7",
			use: {
				...devices["Desktop Chrome"],
				// "Download log" saves a file.
				acceptDownloads: true,
				viewport: { height: 900, width: 1440 },
			},
		},
	],
	reporter: CI
		? [["list"], ["html", { open: "never" }], ["github"]]
		: [["list"], ["html", { open: "never" }]],
	// Fail closed: a flaky journey is a failing journey.
	retries: 0,
	timeout: TEST_TIMEOUT_MS,
	use: {
		actionTimeout: 15_000,
		baseURL: WEB_URL,
		navigationTimeout: 60_000,
		screenshot: "only-on-failure",
		trace: "retain-on-failure",
		video: "retain-on-failure",
	},
	webServer: {
		command: "bun src/stack/main.ts",
		gracefulShutdown: { signal: "SIGTERM", timeout: 30_000 },
		reuseExistingServer: !CI,
		stderr: "pipe",
		stdout: "pipe",
		timeout: STACK_BOOT_TIMEOUT_MS,
		url: `${MAIL_SINK_URL}/ready`,
	},
	workers: CI ? 2 : 3,
});
