import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { GAMES } from "@alchemy/shared/games";
import { PLANS } from "@alchemy/shared/plans";
import { wakerListenPorts } from "@alchemy/shared/waker";
import { Effect } from "effect";
import { gameServerUserData, wakerUserData } from "../src/cloud-init";
import {
	buildGameServerCommand,
	gameServerStackPath,
	stageForSlug,
} from "../src/commands";
import { recordName, zoneCandidates } from "../src/dns";
import {
	gameFirewallRules,
	ipAssignmentTarget,
	readGameServerInputs,
	toLabelValue,
	volumeSizeGb,
} from "../src/game-server";
import { collectApiEnv, readPlatformInputs } from "../src/platform";
import { buildWakerBundle } from "../src/waker-bundle";
import {
	readWakerInputs,
	wakerFirewallRules,
	wakerResourceIds,
} from "../src/wakers";

const repoRoot = resolve(import.meta.dir, "../../..");

const baseEnv = {
	GS_AGENT_TOKEN: "a".repeat(40),
	GS_CONTROL_PLANE_URL: "https://api.example.com",
	GS_GAME_ID: "cs2",
	GS_LOCATION: "fsn1",
	GS_PLAN_ID: "ember",
	GS_RUNNING: "true",
	GS_SERVER_ID: "65f0c0ffee0123456789abcd",
	GS_SLUG: "cs2-abc123",
} as const;

describe("stageForSlug", () => {
	test("prefixes and sanitizes", () => {
		expect(stageForSlug("abc-123")).toBe("gs-abc-123");
		expect(stageForSlug("ABC__x--y-")).toBe("gs-abc__x-y");
		expect(stageForSlug("a.b c")).toBe("gs-a-b-c");
	});
	test("rejects empty slugs", () => {
		expect(() => stageForSlug("---")).toThrow();
	});
});

describe("buildGameServerCommand", () => {
	test("builds a deploy invocation", () => {
		const { cmd, cwd, env } = buildGameServerCommand("deploy", {
			env: { ...baseEnv, GS_SSH_KEYS: undefined },
			extraEnv: { FOO: "bar" },
			hcloudToken: "tok",
			repoRoot,
			stage: stageForSlug(baseEnv.GS_SLUG),
		});
		expect(cwd).toBe(repoRoot);
		expect(cmd[0]).toBe("bun");
		expect(existsSync(cmd[1] ?? "")).toBe(true);
		expect(cmd.slice(2)).toEqual([
			"deploy",
			"--config",
			gameServerStackPath(repoRoot),
			"--stage",
			"gs-cs2-abc123",
			"--yes",
			"--no-input",
		]);
		expect(env.CI).toBe("true");
		expect(env.HCLOUD_TOKEN).toBe("tok");
		expect(env.GS_RUNNING).toBe("true");
		expect(env.FOO).toBe("bar");
		expect("GS_SSH_KEYS" in env).toBe(false);
		expect(existsSync(gameServerStackPath(repoRoot))).toBe(true);
	});
	test("builds a destroy invocation and validates input", () => {
		const { cmd } = buildGameServerCommand("destroy", {
			env: baseEnv,
			hcloudToken: "tok",
			repoRoot,
			stage: "gs-x1",
		});
		expect(cmd[2]).toBe("destroy");
		expect(() =>
			buildGameServerCommand("deploy", {
				env: baseEnv,
				hcloudToken: "",
				repoRoot,
				stage: "gs-x1",
			})
		).toThrow();
		expect(() =>
			buildGameServerCommand("deploy", {
				env: baseEnv,
				hcloudToken: "t",
				repoRoot,
				stage: "bad stage!",
			})
		).toThrow();
	});
});

describe("readGameServerInputs", () => {
	test("parses the contract and optional knobs", () => {
		const inputs = readGameServerInputs({
			...baseEnv,
			GS_SSH_ALLOWED_CIDRS: "203.0.113.4/32",
			GS_STABLE_IP: "false",
			GS_VOLUME_GB: "60",
		});
		expect(inputs.game.id).toBe("cs2");
		expect(inputs.plan.hetznerServerType).toBe("cx33");
		expect(inputs.options.stableIp).toBe(false);
		expect(inputs.options.volumeGbFloor).toBe(60);
		expect(inputs.options.sshAllowedCidrs).toEqual(["203.0.113.4/32"]);
	});
	test("defaults", () => {
		const inputs = readGameServerInputs({ ...baseEnv });
		expect(inputs.options.stableIp).toBe(true);
		expect(inputs.options.retainVolume).toBe(false);
		expect(inputs.options.sshAllowedCidrs).toEqual(["0.0.0.0/0", "::/0"]);
	});
	test("reports invalid env readably", () => {
		expect(() =>
			readGameServerInputs({ ...baseEnv, GS_GAME_ID: "doom" })
		).toThrow("GS_GAME_ID");
		expect(() =>
			readGameServerInputs({ ...baseEnv, GS_SSH_ALLOWED_CIDRS: "nope" })
		).toThrow("CIDR");
	});
});

describe("firewall", () => {
	test("opens the game's public ports, ICMP and SSH", () => {
		const rules = gameFirewallRules(GAMES.cs2, ["198.51.100.1/32"]);
		const keys = rules.map((r) => `${r.protocol}/${r.port ?? "-"}`);
		expect(keys).toContain("udp/27015");
		expect(keys).toContain("tcp/27015");
		expect(keys).toContain("udp/27020");
		expect(keys).toContain("icmp/-");
		const ssh = rules.find((r) => r.port === "22");
		expect(ssh?.sourceIps).toEqual(["198.51.100.1/32"]);
		expect(new Set(keys).size).toBe(keys.length);
	});
});

describe("helpers", () => {
	test("label values", () => {
		expect(toLabelValue("-a b/c-")).toBe("a-b-c");
		expect(toLabelValue("x".repeat(80)).length).toBe(63);
	});
	test("dns", () => {
		expect(zoneCandidates("Play.Example.com.")).toEqual([
			"play.example.com",
			"example.com",
		]);
		expect(
			recordName("abc", { name: "example.com", prefix: "play", zoneId: 1 })
		).toBe("abc.play");
		expect(
			recordName("abc", { name: "example.com", prefix: "", zoneId: 1 })
		).toBe("abc");
	});
	test("cloud-init", () => {
		const script = gameServerUserData({
			floatingIpv4: "203.0.113.9",
			image: GAMES["minecraft-java"].image,
		});
		expect(script.startsWith("#!/bin/bash")).toBe(true);
		expect(script).toContain("203.0.113.9");
		// v3 H5: Docker from its apt repo (pinned key), Bun from a pinned zip.
		expect(script).toContain("https://download.docker.com/linux/ubuntu");
		expect(script).not.toContain("get.docker.com");
		expect(script).toContain(`docker pull ${GAMES["minecraft-java"].image}`);
		expect(script).toContain("alchemy-install-bun");
		expect(script).not.toContain("bun.sh/install");
		expect(Buffer.byteLength(script)).toBeLessThan(24 * 1024);
		expect(() => gameServerUserData({ image: "evil; rm -rf /" })).toThrow();
		expect(() =>
			gameServerUserData({ floatingIpv4: "1.2.3", image: "x" })
		).toThrow();
		const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample op@example";
		const withKeys = gameServerUserData({
			authorizedKeys: [key],
			image: "x",
		});
		expect(withKeys).toContain("/root/.ssh/authorized_keys");
		expect(withKeys).toContain(`\n${key}\n`);
		expect(gameServerUserData({ image: "x" })).not.toContain("authorized_keys");
		for (const bad of [
			"not-a-key AAAA",
			"ssh-ed25519 AAAA\nrm -rf /",
			"ssh-ed25519 AAAA ALCHEMY_AUTHORIZED_KEYS",
		]) {
			expect(() =>
				gameServerUserData({ authorizedKeys: [bad], image: "x" })
			).toThrow();
		}
	});
	test("repo layout", () => {
		expect(existsSync(join(repoRoot, "alchemy.run.ts"))).toBe(true);
	});
});

describe("wake-on-connect (game-server stack)", () => {
	test("GS_WAKER_SERVER_ID is parsed", () => {
		expect(readGameServerInputs({ ...baseEnv }).wakerServerId).toBeUndefined();
		expect(
			readGameServerInputs({
				...baseEnv,
				GS_RUNNING: "false",
				GS_WAKER_SERVER_ID: "424242",
			}).wakerServerId
		).toBe(424_242);
		expect(() =>
			readGameServerInputs({ ...baseEnv, GS_WAKER_SERVER_ID: "abc" })
		).toThrow("GS_WAKER_SERVER_ID");
		expect(() =>
			readGameServerInputs({ ...baseEnv, GS_WAKER_SERVER_ID: "0" })
		).toThrow("GS_WAKER_SERVER_ID");
	});

	test("the waker stub is selected only while hibernated", () => {
		expect(
			ipAssignmentTarget({ running: true, stableIp: true, wakerServerId: 7 })
		).toEqual({ kind: "vm" });
		expect(
			ipAssignmentTarget({ running: false, stableIp: true, wakerServerId: 7 })
		).toEqual({ kind: "waker", serverId: 7 });
		expect(
			ipAssignmentTarget({
				running: false,
				stableIp: true,
				wakerServerId: undefined,
			})
		).toEqual({ kind: "none" });
		// No Floating IP -> nothing to route to a waker.
		expect(
			ipAssignmentTarget({ running: false, stableIp: false, wakerServerId: 7 })
		).toEqual({ kind: "none" });
		expect(
			ipAssignmentTarget({ running: true, stableIp: false, wakerServerId: 7 })
		).toEqual({ kind: "none" });
	});

	test("the stack keeps one IpAssignment id and outputs the waker + volume size", () => {
		const source = readFileSync(
			join(import.meta.dir, "../src/game-server.ts"),
			"utf8"
		);
		expect(source.match(/FloatingIpAssignment\("IpAssignment"/g)).toHaveLength(
			1
		);
		expect(source).toContain("wakerServerId:");
		expect(source).toContain("volumeGb: volumeSize");
	});

	test("hibernate command forwards GS_WAKER_SERVER_ID", () => {
		const { env } = buildGameServerCommand("deploy", {
			env: { ...baseEnv, GS_RUNNING: "false", GS_WAKER_SERVER_ID: "99" },
			hcloudToken: "tok",
			repoRoot,
			stage: "gs-x1",
		});
		expect(env.GS_RUNNING).toBe("false");
		expect(env.GS_WAKER_SERVER_ID).toBe("99");
	});
});

describe("plan change (F6)", () => {
	test("volume size never drops below the floor", () => {
		expect(volumeSizeGb(PLANS.ember, 0)).toBe(
			Math.max(PLANS.ember.volumeGb, 10)
		);
		expect(volumeSizeGb(PLANS.ember, 500)).toBe(500);
	});

	test("volumeGbFloor is sent as GS_VOLUME_GB (larger of platform and server floor)", () => {
		const command = (volumeGbFloor?: number | null) =>
			buildGameServerCommand("deploy", {
				env: baseEnv,
				hcloudToken: "tok",
				repoRoot,
				stage: "gs-x1",
				volumeGbFloor,
			}).env;
		const previous = process.env.GS_VOLUME_GB;
		try {
			process.env.GS_VOLUME_GB = "";
			expect(command(undefined).GS_VOLUME_GB).toBeUndefined();
			expect(command(80).GS_VOLUME_GB).toBe("80");
			process.env.GS_VOLUME_GB = "100";
			expect(command(80).GS_VOLUME_GB).toBe("100");
			expect(command(120).GS_VOLUME_GB).toBe("120");
			expect(command(null).GS_VOLUME_GB).toBe("100");
			expect(() => command(1.5)).toThrow("volumeGbFloor");
		} finally {
			if (previous === undefined) {
				delete process.env.GS_VOLUME_GB;
			} else {
				process.env.GS_VOLUME_GB = previous;
			}
		}
	});
});

describe("platform wakers", () => {
	const platformEnv = {
		BETTER_AUTH_SECRET: "s".repeat(32),
		DATABASE_URL: "mongodb://localhost/test",
		HCLOUD_TOKEN: "h",
		PLATFORM_DOMAIN: "example.com",
		PLATFORM_REPO_URL: "https://github.com/example/repo.git",
	};
	const token = "w".repeat(32);

	test("waker firewall, server and service ids are pairwise distinct", () => {
		const ids = ["fsn1", "ash"].flatMap((location) =>
			Object.values(wakerResourceIds(location))
		);
		expect(new Set(ids).size).toBe(ids.length);
		expect(wakerResourceIds("fsn1")).toEqual({
			firewall: "WakerFirewall-fsn1",
			server: "Waker-fsn1",
			service: "WakerService-fsn1",
		});
		const source = readFileSync(
			join(import.meta.dir, "../src/wakers.ts"),
			"utf8"
		);
		expect(source).toContain("Server(ids.server,");
		expect(source).toContain("Firewall(ids.firewall,");
		// Each waker VM gets only its derived credential, never the master token.
		expect(source).toContain("wakerNodeToken(shared.token, node.location, id)");
		expect(source).not.toContain("WAKER_TOKEN: shared.token");
	});

	test("no locations = no wakers", () => {
		expect(readPlatformInputs(platformEnv).wakers).toEqual({
			nodes: [],
			token: undefined,
		});
	});

	test("parses locations, default and overridden server types", () => {
		expect(
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "fsn1, ash,FSN1,sin",
				WAKER_TOKEN: token,
			})
		).toEqual({
			nodes: [
				{ location: "fsn1", serverType: "cx23" },
				{ location: "ash", serverType: "cpx11" },
				{ location: "sin", serverType: "cpx11" },
			],
			token,
		});
		expect(
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "nbg1,hil",
				PLATFORM_WAKER_SERVER_TYPE: "cpx22",
				WAKER_TOKEN: token,
			}).nodes.map((n) => n.serverType)
		).toEqual(["cpx22", "cpx22"]);
		expect(
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "nbg1,hil",
				PLATFORM_WAKER_SERVER_TYPE: "hil=cpx21",
				WAKER_TOKEN: token,
			}).nodes.map((n) => n.serverType)
		).toEqual(["cx23", "cpx21"]);
	});

	test("rejects unknown locations, bad types and a missing token", () => {
		expect(() =>
			readWakerInputs({ PLATFORM_WAKER_LOCATIONS: "mars", WAKER_TOKEN: token })
		).toThrow("unknown location");
		expect(() =>
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "fsn1",
				PLATFORM_WAKER_SERVER_TYPE: "mars=cx23",
				WAKER_TOKEN: token,
			})
		).toThrow("unknown location");
		expect(() =>
			readWakerInputs({
				PLATFORM_WAKER_LOCATIONS: "fsn1",
				PLATFORM_WAKER_SERVER_TYPE: "rm -rf",
				WAKER_TOKEN: token,
			})
		).toThrow("server type");
		expect(() => readWakerInputs({ PLATFORM_WAKER_LOCATIONS: "fsn1" })).toThrow(
			"WAKER_TOKEN"
		);
		expect(() =>
			readPlatformInputs({ ...platformEnv, PLATFORM_WAKER_LOCATIONS: "nope" })
		).toThrow("unknown location");
	});

	test("WAKER_TOKEN reaches the API env", () => {
		expect(
			collectApiEnv(
				{ ...platformEnv, WAKER_TOKEN: token },
				{ apiHost: "api.example.com", appHost: "app.example.com" }
			).WAKER_TOKEN
		).toBe(token);
	});

	test("waker firewall opens every catalog game port, ICMP and SSH", () => {
		const rules = wakerFirewallRules(["198.51.100.1/32"]);
		const keys = rules.map((r) => `${r.protocol}/${r.port ?? "-"}`);
		for (const port of wakerListenPorts()) {
			expect(keys).toContain(`${port.protocol}/${port.port}`);
		}
		expect(keys).toContain("icmp/-");
		expect(rules.find((r) => r.port === "22")?.sourceIps).toEqual([
			"198.51.100.1/32",
		]);
		expect(
			wakerFirewallRules([]).find((r) => r.port === "22")?.sourceIps
		).toEqual(["0.0.0.0/0", "::/0"]);
	});

	test("waker cloud-init installs Bun and enables non-local binds, no Docker", () => {
		const script = wakerUserData();
		expect(script.startsWith("#!/bin/bash")).toBe(true);
		expect(script).toContain("alchemy-install-bun");
		expect(script).toContain("net.ipv4.ip_nonlocal_bind = 1");
		expect(script).not.toContain("docker");
	});

	test("the waker bundles into one Bun file", async () => {
		const dir = await Effect.runPromise(buildWakerBundle);
		const bundle = readFileSync(join(dir, "waker.js"), "utf8");
		expect(bundle).toContain("x-waker-location");
		expect(bundle).toContain("Source Engine Query");
	});
});
