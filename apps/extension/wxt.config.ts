import { defineConfig } from "wxt";

/**
 * Default control-plane origins. Override at build time with
 * `WXT_API_URL` / `WXT_WEB_URL`, or at runtime from the options page (which
 * asks for the matching optional host permission).
 */
const API_URL = process.env.WXT_API_URL ?? "http://localhost:3000";
const WEB_URL = process.env.WXT_WEB_URL ?? "http://localhost:3001";

const ANY_ORIGIN = ["https://*/*", "http://*/*"];

function originPattern(url: string): string {
	return `${new URL(url).origin}/*`;
}

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
	manifest: ({ manifestVersion }) => ({
		action: { default_title: "Alchemy Game Cloud" },
		description:
			"See your Alchemy Game Cloud servers at a glance: status, connect addresses and quick power actions.",
		host_permissions: [
			...new Set([originPattern(API_URL), originPattern(WEB_URL)]),
		],
		name: "Alchemy Game Cloud",
		// MV3 takes optional host patterns separately; MV2 (Firefox) lists them
		// in optional_permissions.
		...(manifestVersion === 3
			? { optional_host_permissions: ANY_ORIGIN }
			: { optional_permissions: ANY_ORIGIN }),
		permissions: ["storage", "alarms"],
	}),
	modules: ["@wxt-dev/module-react"],
});
