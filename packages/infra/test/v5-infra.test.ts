import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { HetznerServerTypesResponse } from "@alchemy/shared/availability";
import { GAME_LIST, GAMES } from "@alchemy/shared/games";
import { PLANS } from "@alchemy/shared/plans";
import { SFTP_PORT } from "@alchemy/shared/sftp";

import {
	buildGameServerCommand,
	GAME_SERVER_OUTPUT_KEYS,
} from "../src/commands";
import {
	CUSTOMER_BASE_STACK_NAME,
	customerBasePlan,
	fetchControlPlaneCidrs,
	readCustomerBaseInputs,
	resolveSshSources,
} from "../src/customer-base";
import { DOCS_PORT } from "../src/docs-site";
import {
	appliedServerIds,
	LABEL_PREFIX as FIREWALL_LABEL_PREFIX,
	fetchGameFirewallAttachments,
	fetchGameFirewallIds,
	formatGameFirewallIdsEnv,
	GAME_FIREWALL_ROLE,
	gameFirewallLabels,
	parseGameFirewallIdsEnv,
} from "../src/game-firewalls";
import {
	extrasFirewallRules,
	GAME_SERVER_IMAGE,
	gameFirewallRules,
	gameServerPlan,
	LABEL_PREFIX,
	readGameServerInputs,
} from "../src/game-server";
import type { FetchLike } from "../src/hetzner-api";
import { HetznerApiError, hetznerGet, hetznerList } from "../src/hetzner-api";
import {
	collectApiEnv,
	collectWebEnv,
	fetchExistingWakerTypes,
	launchWarnings,
	readPlatformInputs,
	readWakerInputs,
	resolveWakerNodes,
} from "../src/platform";
import {
	API_PORT,
	renderCaddyfile,
	WEB_PORT,
} from "../src/platform-supervisor";
import {
	capacityFallbackServerTypes,
	pickServerType,
	SERVER_TYPE_MEMORY_MB,
	serverTypeOverrideError,
	WAKER_SERVER_TYPE_CANDIDATES,
	ZONE_WAKER_LOCATION,
} from "../src/server-types";

const repoRoot = resolve(import.meta.dir, "../../..");
const source = (file: string) =>
	readFileSync(join(import.meta.dir, "../src", file), "utf8");

const javaEnv = {
	GS_AGENT_TOKEN: "a".repeat(40),
	GS_CONTROL_PLANE_URL: "https://api.example.com",
	GS_GAME_ID: "minecraft-java",
	GS_LOCATION: "nbg1",
	GS_PLAN_ID: "spark",
	GS_RUNNING: "true",
	GS_SERVER_ID: "65f0c0ffee0123456789abcd",
	GS_SLUG: "mc-abc123",
} as const;

const planFor = (overrides: Record<string, string> = {}) =>
	gameServerPlan(readGameServerInputs({ ...javaEnv, ...overrides }));

const ruleKeys = (rules: { port?: string; protocol: string }[]) =>
	rules.map((rule) => `${rule.protocol}/${rule.port ?? "-"}`);

/** A fake fetch serving JSON bodies by path (query ignored) and recording URLs. */
const fakeFetch = (
	routes: Record<string, unknown[] | unknown>,
	seen: string[] = []
): FetchLike => {
	const pages = new Map<string, number>();
	return (input) => {
		seen.push(input);
		const url = new URL(input);
		const route = routes[url.pathname];
		if (route === undefined) {
			return Promise.resolve(new Response("not found", { status: 404 }));
		}
		if (Array.isArray(route)) {
			const index = pages.get(url.pathname) ?? 0;
			pages.set(url.pathname, index + 1);
			return Promise.resolve(Response.json(route[index]));
		}
		return Promise.resolve(Response.json(route));
	};
};

describe("B4: shared game firewalls (CustomerBase)", () => {
	test("CustomerBase declares one labelled Firewall per catalog game with the game rules", () => {
		const plan = customerBasePlan(GAME_LIST, ["10.0.0.1/32"]);
		expect(plan.map((entry) => entry.gameId).sort()).toEqual(
			GAME_LIST.map((game) => game.id).sort()
		);
		for (const entry of plan) {
			expect(entry.id).toBe(`GameFirewall-${entry.gameId}`);
			expect(entry.labels).toEqual({
				"alchemy-game-cloud/game": entry.gameId,
				"alchemy-game-cloud/role": "game-firewall",
			});
			expect(entry.rules).toEqual(
				gameFirewallRules(GAMES[entry.gameId], ["10.0.0.1/32"])
			);
		}
		expect(CUSTOMER_BASE_STACK_NAME).toBe("CustomerBase");
		expect(FIREWALL_LABEL_PREFIX).toBe(LABEL_PREFIX);
		expect(gameFirewallLabels("cs2")[`${LABEL_PREFIX}/role`]).toBe(
			GAME_FIREWALL_ROLE
		);
		expect(source("customer-base.ts")).toContain("yield* Firewall(plan.id, {");
	});

	test("SSH sources: configured, then the control plane, then anywhere", () => {
		expect(
			resolveSshSources({
				configured: ["1.2.3.4/32"],
				controlPlane: ["5.6.7.8/32"],
			})
		).toEqual({ cidrs: ["1.2.3.4/32"], kind: "configured" });
		expect(
			resolveSshSources({ configured: undefined, controlPlane: ["5.6.7.8/32"] })
		).toEqual({ cidrs: ["5.6.7.8/32"], kind: "control-plane" });
		expect(
			resolveSshSources({ configured: undefined, controlPlane: [] })
		).toEqual({
			cidrs: ["0.0.0.0/0", "::/0"],
			kind: "anywhere",
		});
		expect(
			readCustomerBaseInputs({
				GS_SSH_ALLOWED_CIDRS: "1.2.3.4/32",
				PLATFORM_HCLOUD_TOKEN: " p ",
			})
		).toMatchObject({ configuredSshCidrs: ["1.2.3.4/32"], platformToken: "p" });
		expect(() =>
			readCustomerBaseInputs({ GS_SSH_ALLOWED_CIDRS: "everyone" })
		).toThrow("not a CIDR");
	});

	test("the control plane's /32 is looked up by label in the platform project", async () => {
		const seen: string[] = [];
		const cidrs = await fetchControlPlaneCidrs({
			fetch: fakeFetch(
				{
					"/v1/servers": {
						meta: { pagination: { next_page: null } },
						servers: [
							{ public_net: { ipv4: { ip: "203.0.113.7" } } },
							{ public_net: { ipv4: null } },
						],
					},
				},
				seen
			),
			token: "platform",
		});
		expect(cidrs).toEqual(["203.0.113.7/32"]);
		expect(decodeURIComponent(seen[0] ?? "")).toContain(
			"label_selector=alchemy-game-cloud/role=control-plane"
		);
	});

	test("the provisioner finds a game's Firewall id by label (lowest id wins)", async () => {
		const ids = await fetchGameFirewallIds({
			fetch: fakeFetch({
				"/v1/firewalls": [
					{
						firewalls: [
							{ id: 30, labels: { "alchemy-game-cloud/game": "cs2" } },
							{ id: 12, labels: { "alchemy-game-cloud/game": "tf2" } },
						],
						meta: { pagination: { next_page: 2 } },
					},
					{
						firewalls: [
							{ id: 21, labels: { "alchemy-game-cloud/game": "cs2" } },
							{ id: 99, labels: { "alchemy-game-cloud/game": "mars" } },
						],
						meta: { pagination: { next_page: null } },
					},
				],
			}),
			token: "customer",
		});
		expect(ids).toEqual({ cs2: "21", tf2: "12" });
		expect(formatGameFirewallIdsEnv(ids)).toBe("cs2=21,tf2=12");
		expect(parseGameFirewallIdsEnv("cs2=21, tf2=12")).toEqual(ids);
		expect(() => parseGameFirewallIdsEnv("mars=1")).toThrow("unknown game");
		expect(() => parseGameFirewallIdsEnv("cs2=abc")).toThrow("firewall id");
	});

	test("CustomerBase keeps every server the shared Firewall is applied to", async () => {
		const seen: string[] = [];
		const attachments = await fetchGameFirewallAttachments({
			fetch: fakeFetch(
				{
					"/v1/firewalls": {
						firewalls: [
							{
								applied_to: [
									{ server: { id: 7 }, type: "server" },
									{
										label_selector: { selector: "x=y" },
										type: "label_selector",
									},
									{ server: { id: 3 }, type: "server" },
								],
								id: 30,
								labels: { "alchemy-game-cloud/game": "cs2" },
							},
							{
								applied_to: [{ server: { id: 7 }, type: "server" }],
								id: 31,
								labels: { "alchemy-game-cloud/game": "cs2" },
							},
							{ id: 12, labels: { "alchemy-game-cloud/game": "tf2" } },
						],
						meta: { pagination: { next_page: null } },
					},
				},
				seen
			),
			token: "customer",
		});
		expect(attachments).toEqual({ cs2: [3, 7], tf2: [] });
		expect(decodeURIComponent(seen[0] ?? "")).toContain(
			"label_selector=alchemy-game-cloud/role=game-firewall"
		);
		expect(appliedServerIds({})).toEqual([]);

		const plan = customerBasePlan(GAME_LIST, ["10.0.0.1/32"], attachments);
		const byGame = Object.fromEntries(
			plan.map((entry) => [entry.gameId, entry.applyTo])
		);
		expect(byGame.cs2).toEqual([{ serverId: 3 }, { serverId: 7 }]);
		expect(byGame.tf2).toEqual([]);
		expect(byGame["minecraft-java"]).toEqual([]);
	});

	test("the shared Firewalls are retained on delete and need the customer token", () => {
		const code = source("customer-base.ts");
		expect(code).toContain("applyTo: plan.applyTo,");
		expect(code).toContain(
			".pipe(RemovalPolicy.retain(!inputs.deleteFirewalls))"
		);
		expect(code).toContain("yield* lookupAttachments(inputs.token)");
		expect(readCustomerBaseInputs({}).deleteFirewalls).toBe(false);
		expect(readCustomerBaseInputs({}).token).toBeUndefined();
		const inputs = readCustomerBaseInputs({
			CUSTOMER_BASE_DELETE_FIREWALLS: "true",
			HCLOUD_TOKEN: " customer ",
		});
		expect(inputs.deleteFirewalls).toBe(true);
		expect(inputs.token).toBe("customer");
		// A game server stage only references the shared Firewall by id, so
		// destroying a customer stage can never delete it.
		expect(source("game-server.ts")).toContain(
			"stagePlan.sharedFirewall ? [stagePlan.sharedFirewall] : []"
		);
	});

	test("with GS_FIREWALL_ID the VM uses the shared Firewall and declares none of its own", () => {
		const plan = planFor({ GS_FIREWALL_ID: "4711" });
		expect(plan.sharedFirewall).toEqual({ id: 4711 });
		expect(plan.firewall).toBeNull();
		const program = source("game-server.ts");
		expect(program).toContain('Firewall("Firewall", stagePlan.firewall)');
		expect(program).toContain("firewalls: serverFirewalls,");
		expect(program).toContain(
			"stagePlan.sharedFirewall ? [stagePlan.sharedFirewall] : []"
		);
	});

	test("extra ports and SFTP get a small per-server Firewall next to the shared one", () => {
		const plan = planFor({
			GS_EXTRA_PORTS: "19132/udp,25565/tcp",
			GS_FIREWALL_ID: "4711",
			GS_SFTP_ENABLED: "1",
		});
		// 25565/tcp is already open on the shared Firewall; SSH/ICMP too.
		expect(ruleKeys(plan.firewall?.rules ?? [])).toEqual([
			"udp/19132",
			`tcp/${SFTP_PORT}`,
		]);
		expect(plan.firewall?.labels).toEqual(planFor().firewall?.labels);
		expect(
			extrasFirewallRules(GAMES.cs2, {
				extraPorts: [{ port: 27_015, protocol: "udp" }],
				sftpEnabled: false,
			})
		).toEqual([]);
	});

	test("without GS_FIREWALL_ID the pre-v5 per-server Firewall is unchanged", () => {
		const plan = planFor();
		expect(plan.sharedFirewall).toBeNull();
		expect(plan.firewall?.rules).toEqual(
			gameFirewallRules(GAMES["minecraft-java"], ["0.0.0.0/0", "::/0"])
		);
		expect(() => planFor({ GS_FIREWALL_ID: "abc" })).toThrow("GS_FIREWALL_ID");
	});

	test("switching to the shared Firewall never touches the VM, Volume or IP", () => {
		for (const running of ["true", "false"]) {
			const before = planFor({ GS_RUNNING: running });
			const after = planFor({ GS_FIREWALL_ID: "4711", GS_RUNNING: running });
			expect(after.vm).toEqual(before.vm);
			expect(after.volume).toEqual(before.volume);
			expect(after.floatingIp).toEqual(before.floatingIp);
			expect(after.agentEnv).toEqual(before.agentEnv);
		}
	});

	test("the outputs report the shared and the extras Firewall", () => {
		expect(GAME_SERVER_OUTPUT_KEYS).toContain("extrasFirewallId");
		expect(GAME_SERVER_OUTPUT_KEYS).toContain("firewallId");
		const program = source("game-server.ts");
		expect(program).toContain(
			"firewallId: input.sharedFirewall?.id ?? input.firewall?.id ?? null"
		);
	});
});

describe("B2: GS_STABLE_IP=false (no Static IP add-on, trials)", () => {
	const previous = process.env.GS_STABLE_IP;
	afterEach(() => {
		if (previous === undefined) {
			delete process.env.GS_STABLE_IP;
		} else {
			process.env.GS_STABLE_IP = previous;
		}
	});

	test("no Floating IP, no assignment, and the waker id is ignored", () => {
		for (const running of ["true", "false"]) {
			const plan = planFor({
				GS_RUNNING: running,
				GS_STABLE_IP: "false",
				GS_WAKER_SERVER_ID: "4242",
			});
			expect(plan.floatingIp).toBeNull();
			expect(plan.ipAssignment).toEqual({ kind: "none" });
		}
		expect(
			planFor({ GS_RUNNING: "false", GS_WAKER_SERVER_ID: "4242" }).ipAssignment
		).toEqual({
			kind: "waker",
			serverId: 4242,
		});
	});

	test("DNS follows the VM's own IPv4 without a Floating IP", () => {
		const program = source("game-server.ts");
		expect(program).toContain(
			": (server?.ipv4 as unknown as Output<string> | undefined)"
		);
	});

	test("the per-server stack env value beats the platform-wide passthrough", () => {
		process.env.GS_STABLE_IP = "true";
		const { env } = buildGameServerCommand("deploy", {
			env: { ...javaEnv, GS_STABLE_IP: "false" },
			hcloudToken: "tok",
			repoRoot,
			stage: "gs-mc-abc123",
		});
		expect(env.GS_STABLE_IP).toBe("false");
		expect(readGameServerInputs(env).options.stableIp).toBe(false);
		// Absent per server: the passthrough applies (pre-v5 behaviour).
		const legacy = buildGameServerCommand("deploy", {
			env: javaEnv,
			hcloudToken: "tok",
			repoRoot,
			stage: "gs-mc-abc123",
		}).env;
		expect(readGameServerInputs(legacy).options.stableIp).toBe(true);
	});
});

describe("B3/H2: GS_SERVER_TYPE and GS_IMAGE", () => {
	test("a CPX fallback with the plan's memory replaces the plan's type", () => {
		expect(planFor({ GS_SERVER_TYPE: "cpx22" }).vm?.serverType).toBe("cpx22");
		expect(planFor().vm?.serverType).toBe(PLANS.spark.hetznerServerType);
		expect(() => planFor({ GS_SERVER_TYPE: "cpx12" })).toThrow(
			"less than plan"
		);
		expect(() => planFor({ GS_SERVER_TYPE: "zz99" })).toThrow("not a known");
		expect(serverTypeOverrideError("cpx32", PLANS.spark)).toBeNull();
	});

	test("capacity fallbacks are CPX types with exactly the plan's memory", () => {
		expect(capacityFallbackServerTypes(PLANS.spark)).toEqual([
			"cpx22",
			"cpx21",
		]);
		expect(capacityFallbackServerTypes(PLANS.colossus)).toEqual([
			"cpx62",
			"cpx51",
		]);
		for (const plan of Object.values(PLANS)) {
			expect(SERVER_TYPE_MEMORY_MB[plan.hetznerServerType]).toBe(plan.memoryMb);
		}
	});

	test("GS_IMAGE selects the VM image (golden snapshot), default ubuntu-24.04", () => {
		expect(planFor().vm?.image).toBe(GAME_SERVER_IMAGE);
		expect(planFor({ GS_IMAGE: "123456789" }).vm?.image).toBe("123456789");
	});
});

describe("H5: one waker per network zone", () => {
	const token = "w".repeat(40);
	const stock: HetznerServerTypesResponse = {
		server_types: [
			{ locations: [{ available: false, name: "nbg1" }], name: "cx23" },
			{ locations: [{ available: true, name: "nbg1" }], name: "cpx12" },
		],
	};

	test("a zone name means its waker location", () => {
		expect(
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "eu-central",
				WAKER_TOKEN: token,
			}).nodes
		).toEqual([{ location: "nbg1", serverType: "cx23" }]);
		expect(ZONE_WAKER_LOCATION["eu-central"]).toBe("nbg1");
	});

	test("two wakers in one zone are refused", () => {
		expect(() =>
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "nbg1,fsn1",
				WAKER_TOKEN: token,
			})
		).toThrow("network zone eu-central");
	});

	test("explicit type wins, an existing waker keeps its type, a new one gets stock", () => {
		const nodes = [{ location: "nbg1" as const, serverType: "cx23" }];
		expect(
			resolveWakerNodes(nodes, { configured: ["nbg1"], existing: {}, stock })
		).toEqual(nodes);
		expect(
			resolveWakerNodes(nodes, {
				configured: [],
				existing: { nbg1: "cx22" },
				stock,
			})
		).toEqual([{ location: "nbg1", serverType: "cx22" }]);
		expect(
			resolveWakerNodes(nodes, { configured: [], existing: {}, stock })
		).toEqual([{ location: "nbg1", serverType: "cpx12" }]);
		expect(
			resolveWakerNodes(nodes, {
				configured: [],
				existing: {},
				stock: undefined,
			})
		).toEqual(nodes);
		expect(
			pickServerType(WAKER_SERVER_TYPE_CANDIDATES.hel1, "hel1", undefined)
		).toBe("cpx12");
		expect(
			readPlatformInputs({
				...platformEnv,
				PLATFORM_WAKER_LOCATIONS: "nbg1",
				PLATFORM_WAKER_SERVER_TYPE: "cpx22",
				WAKER_TOKEN: token,
			}).wakerTypeConfigured
		).toContain("nbg1");
	});

	test("existing waker types are read by label", async () => {
		const types = await fetchExistingWakerTypes({
			fetch: fakeFetch({
				"/v1/servers": {
					meta: { pagination: { next_page: null } },
					servers: [
						{
							labels: { "alchemy-game-cloud/location": "nbg1" },
							server_type: { name: "cx22" },
						},
						{ labels: {}, server_type: { name: "cx23" } },
					],
				},
			}),
			token: "platform",
		});
		expect(types).toEqual({ nbg1: "cx22" });
	});

	test("a waker outside the launch zones warns about its fixed cost", () => {
		const warnings = launchWarnings(
			{ EMAIL_FROM: "a@b.c", RESEND_API_KEY: "re_x" },
			{
				docsHost: "docs.example.com",
				wakers: {
					nodes: [{ location: "ash", serverType: "cpx11" }],
					token,
				},
			}
		);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("us-east");
	});
});

const platformEnv = {
	BETTER_AUTH_SECRET: "s".repeat(32),
	DATABASE_URL: "mongodb://localhost/test",
	HCLOUD_TOKEN: "h",
	PLATFORM_DOMAIN: "example.com",
	PLATFORM_REPO_URL: "https://github.com/example/repo.git",
};
const hosts = { apiHost: "api.example.com", appHost: "app.example.com" };

describe("B8: production wiring", () => {
	test("email, support, legal and capacity limits reach the API", () => {
		const optionalEnv = {
			EMAIL_FROM: "Alchemy <noreply@example.com>",
			HETZNER_LIMIT_FIREWALLS: "20",
			HETZNER_LIMIT_SERVERS: "100",
			LEGAL_COMPANY_NAME: "Example GmbH",
			LEGAL_CONTACT_EMAIL: "legal@example.com",
			RESEND_API_KEY: "re_123",
			STATUS_PAGE_URL: "https://status.example.com",
			SUPPORT_DISCORD_URL: "https://discord.gg/example",
			SUPPORT_EMAIL: "support@example.com",
		};
		const apiEnv = collectApiEnv({ ...platformEnv, ...optionalEnv }, hosts);
		for (const [key, value] of Object.entries(optionalEnv)) {
			expect(apiEnv[key]).toBe(value);
		}
		expect(collectApiEnv(platformEnv, hosts).RESEND_API_KEY).toBeUndefined();
	});

	test("test-only seams can never reach the production API", () => {
		expect(() =>
			collectApiEnv(
				{ ...platformEnv, PLATFORM_API_ENV_E2E_MAIL_SINK_URL: "http://sink" },
				hosts
			)
		).toThrow("test-only");
		expect(() =>
			collectApiEnv(
				{ ...platformEnv, PLATFORM_API_ENV_NOTIFY_ALLOW_PRIVATE_HOSTS: "1" },
				hosts
			)
		).toThrow("test-only");
		expect(
			collectApiEnv({ ...platformEnv, E2E_MAIL_SINK_URL: "http://sink" }, hosts)
				.E2E_MAIL_SINK_URL
		).toBeUndefined();
	});

	test("with PLATFORM_DOCS_HOST the docs site is deployed and the web links to it", () => {
		const inputs = readPlatformInputs({
			...platformEnv,
			NEXT_PUBLIC_DOCS_GITHUB_REPO: "example/repo",
			PLATFORM_DOCS_HOST: "Docs.Example.com",
		});
		expect(inputs.docsHost).toBe("docs.example.com");
		expect(inputs.webEnv.NEXT_PUBLIC_DOCS_URL).toBe("https://docs.example.com");
		expect(inputs.docsEnv).toEqual({
			NEXT_PUBLIC_DOCS_GITHUB_REPO: "example/repo",
			NEXT_PUBLIC_DOCS_URL: "https://docs.example.com",
			NODE_ENV: "production",
		});
		// An explicit URL (e.g. a docs site hosted elsewhere) wins.
		expect(
			collectWebEnv(
				{ NEXT_PUBLIC_DOCS_URL: "https://help.example.org" },
				{ apiHost: "api.example.com", docsHost: "docs.example.com" }
			).NEXT_PUBLIC_DOCS_URL
		).toBe("https://help.example.org");
		const off = readPlatformInputs(platformEnv);
		expect(off.docsEnv).toBeNull();
		expect(off.webEnv.NEXT_PUBLIC_DOCS_URL).toBeUndefined();
	});

	test("the web gets the site URL and the legal placeholders when set", () => {
		const web = collectWebEnv(
			{
				LEGAL_JURISDICTION: "Germany",
				NEXT_PUBLIC_SITE_URL: "https://example.com",
			},
			{ apiHost: "api.example.com" }
		);
		expect(web.NEXT_PUBLIC_SITE_URL).toBe("https://example.com");
		expect(web.LEGAL_JURISDICTION).toBe("Germany");
	});

	test("missing email or docs wiring warns at plan time", () => {
		const nothing = launchWarnings(platformEnv, {
			docsHost: undefined,
			wakers: { nodes: [], token: undefined },
		});
		expect(nothing.some((w) => w.includes("RESEND_API_KEY"))).toBe(true);
		expect(nothing.some((w) => w.includes("PLATFORM_DOCS_HOST"))).toBe(true);
		const wired = launchWarnings(
			{ ...platformEnv, EMAIL_FROM: "a@b.c", RESEND_API_KEY: "re_x" },
			{ docsHost: "docs.example.com", wakers: { nodes: [], token: undefined } }
		);
		expect(wired).toEqual([]);
		expect(
			readPlatformInputs(platformEnv).warnings.some((w) =>
				w.includes("RESEND_API_KEY")
			)
		).toBe(true);
	});

	test("Caddy serves the docs host on its own local port", () => {
		const base = { apiHost: "api.example.com", appHost: "app.example.com" };
		const without = renderCaddyfile(base);
		expect(without).not.toContain("docs.example.com");
		expect(without).toContain(`reverse_proxy 127.0.0.1:${WEB_PORT}`);
		const withDocs = renderCaddyfile({ ...base, docsHost: "docs.example.com" });
		expect(withDocs.startsWith(without)).toBe(true);
		expect(withDocs).toContain(
			`docs.example.com {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:${DOCS_PORT}\n}`
		);
		expect(new Set([DOCS_PORT, WEB_PORT, API_PORT]).size).toBe(3);
		expect(() => renderCaddyfile({ ...base, docsHost: "docs;rm -rf" })).toThrow(
			"unsafe host"
		);
	});

	test("the platform declares the docs site, its DNS record and the Caddy host", () => {
		const program = source("platform.ts");
		expect(program).toContain(
			'DocsSite("Docs", { env: inputs.docsEnv, server: control })'
		);
		expect(program).toContain('hosts.push(["DocsDns", inputs.docsHost])');
		expect(program).toContain("PLATFORM_DOCS_HOST: inputs.docsHost");
		expect(program).toContain("yield* checkGameDnsZone(inputs.apiEnv)");
		expect(source("docs-site.ts")).toContain("port,");
	});
});

describe("Hetzner API client", () => {
	test("follows pagination and sends the token", async () => {
		const seen: string[] = [];
		const items = await hetznerList<{ id: number }>("/servers", "servers", {
			fetch: fakeFetch(
				{
					"/v1/servers": [
						{ meta: { pagination: { next_page: 2 } }, servers: [{ id: 1 }] },
						{ meta: { pagination: { next_page: null } }, servers: [{ id: 2 }] },
					],
				},
				seen
			),
			token: "t",
		});
		expect(items).toEqual([{ id: 1 }, { id: 2 }]);
		expect(seen[1]).toContain("page=2");
	});

	test("errors carry the status; a token is required", async () => {
		const failing: FetchLike = () =>
			Promise.resolve(new Response("nope", { status: 403 }));
		const error = await hetznerGet("/pricing", {
			fetch: failing,
			token: "t",
		}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HetznerApiError);
		expect((error as HetznerApiError).status).toBe(403);
		expect(hetznerGet("/pricing", { token: "" })).rejects.toThrow("token");
	});
});
