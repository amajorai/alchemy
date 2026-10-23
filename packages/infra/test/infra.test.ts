import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { GAMES } from "@alchemy/shared/games";

import { gameServerUserData } from "../src/cloud-init";
import {
	buildGameServerCommand,
	gameServerStackPath,
	stageForSlug,
} from "../src/commands";
import { recordName, zoneCandidates } from "../src/dns";
import {
	gameFirewallRules,
	readGameServerInputs,
	toLabelValue,
} from "../src/game-server";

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
		expect(script).toContain("get.docker.com");
		expect(script).toContain(`docker pull ${GAMES["minecraft-java"].image}`);
		expect(script).toContain("bun.sh/install");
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
