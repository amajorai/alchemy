/**
 * v6 M11 boot contract: infra (cloud-init + the agent unit env the stack
 * deploys) and the agent (`parseAgentConfig`) must agree for every game ×
 * plan × Static IP combination, so drift fails here instead of bricking a VM.
 *
 * For each case the test renders the game VM's first-boot script exactly as
 * the GameServer stack does (`gameServerVmUserData`), renders the agent's
 * `/opt/<unit>/env` with Alchemy's own `renderEnvFile`, reads it back with
 * systemd EnvironmentFile quoting, and feeds it to the agent's config
 * parser (read-only import from apps/agent/src/config.ts).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAgentConfig, tunnelUrl } from "@alchemy/agent/config";
import {
	AGENT_VOLUME_MOUNT_PATH,
	BUN_INSTALLER,
	DEFAULT_STATE_DIR,
	EGRESS_UNIT,
} from "@alchemy/agent/service";
import { EGRESS_ENV_PATH, SNAT_ENV_KEY } from "@alchemy/shared/fleet";
import { GAME_LIST } from "@alchemy/shared/games";
import { PLAN_LIST } from "@alchemy/shared/plans";
import { AGENT_CONNECT_PATH } from "@alchemy/shared/protocol";
import { renderEnvFile } from "alchemy/Hetzner/hosted";
import { composeUserData } from "alchemy/Hetzner/Server";
import { spawnSync, YAML } from "bun";

import { BUN_INSTALLER_PATH } from "../src/cloud-init";
import {
	GAME_HOST_KEY_COMMENT,
	gameServerPlan,
	gameServerVmUserData,
	readGameServerInputs,
} from "../src/game-server";
import {
	deriveHostKeySeed,
	HOST_KEY_BOOT_SCRIPT_PATH,
	hostKeyFromSeed,
} from "../src/host-keys";

const CONTROL_PLANE_URL = "https://api.example.com";
const FLOATING_IPV4 = "203.0.113.7";
/** Hetzner's limit on user data. */
const MAX_USER_DATA_BYTES = 32 * 1024;
/** One line of Alchemy's env file: `KEY='value'` (no quote or newline in value). */
const ENV_FILE_LINE = /^([A-Z_][A-Z0-9_]*)='([^'\n\\]*)'$/;
const DIGEST_PINNED = /@sha256:[0-9a-f]{64}$/;
/** v7 L5: a fixed stack seed, so the host-key mode renders deterministically. */
const HOST_KEY = hostKeyFromSeed(
	deriveHostKeySeed("ab".repeat(32), "Vm"),
	GAME_HOST_KEY_COMMENT
);

/** A server token like the provisioner's (`randomBytes(32).toString("base64url")`). */
const agentTokenFor = (seed: string): string =>
	createHash("sha256").update(seed).digest("base64url");

/**
 * Reads an EnvironmentFile as systemd would for the subset Alchemy writes:
 * every value single-quoted, with no quote, backslash or newline inside it.
 * Anything else fails the contract (systemd would mangle it).
 */
const parseEnvFile = (text: string): Record<string, string> => {
	const env: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const match = ENV_FILE_LINE.exec(line);
		if (!match) {
			throw new Error(`env file line is not KEY='value': ${line}`);
		}
		const [, key, value] = match as unknown as [string, string, string];
		env[key] = value;
	}
	return env;
};

/** The body of a quoted heredoc `<<'<DELIM>'` in a script. */
const heredoc = (script: string, delimiter: string): string => {
	const start = script.indexOf(`<<'${delimiter}'\n`);
	const end = script.indexOf(`\n${delimiter}\n`, start);
	if (start < 0 || end < 0) {
		throw new Error(`heredoc ${delimiter} not found`);
	}
	return script.slice(start + delimiter.length + 5, end + 1);
};

/** `KEY=value` lines (the egress env file cloud-init writes). */
const parsePlainEnv = (text: string): Record<string, string> =>
	Object.fromEntries(
		text
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => {
				const index = line.indexOf("=");
				return [line.slice(0, index), line.slice(index + 1)];
			})
	);

const bashParses = (script: string): boolean => {
	const dir = mkdtempSync(join(tmpdir(), "alchemy-boot-"));
	const file = join(dir, "user-data.sh");
	writeFileSync(file, script);
	return spawnSync(["bash", "-n", file]).exitCode === 0;
};

interface BootCase {
	readonly gameId: string;
	readonly planId: string;
	readonly stableIp: boolean;
}

const cases: BootCase[] = GAME_LIST.flatMap((game) =>
	PLAN_LIST.flatMap((plan) =>
		[true, false].map((stableIp) => ({
			gameId: game.id,
			planId: plan.id,
			stableIp,
		}))
	)
);

const renderBoot = ({ gameId, planId, stableIp }: BootCase) => {
	const plan = PLAN_LIST.find((candidate) => candidate.id === planId);
	const location = plan?.locations[0];
	if (!location) {
		throw new Error(`plan ${planId} has no location`);
	}
	const serverId = createHash("sha1")
		.update(`${gameId}/${planId}`)
		.digest("hex")
		.slice(0, 24);
	const stackEnv = {
		GS_AGENT_TOKEN: agentTokenFor(serverId),
		GS_CONTROL_PLANE_URL: CONTROL_PLANE_URL,
		GS_GAME_ID: gameId,
		GS_LOCATION: location,
		GS_PLAN_ID: planId,
		GS_RUNNING: "true",
		GS_SERVER_ID: serverId,
		GS_SLUG: `s-${serverId.slice(0, 8)}`,
		GS_STABLE_IP: stableIp ? "true" : "false",
	};
	const inputs = readGameServerInputs(stackEnv);
	const stagePlan = gameServerPlan(inputs);
	if (!(stagePlan.vm && stagePlan.agentEnv)) {
		throw new Error("a running stack must declare the VM and the agent");
	}
	// The stack passes the Floating IP's address exactly when it declares one.
	const floatingIpv4 = stagePlan.floatingIp ? FLOATING_IPV4 : undefined;
	const userData = gameServerVmUserData(stagePlan.vm.host, floatingIpv4);
	// v7 L5 (GS_HOST_KEYS=1): the same script inside the host-key cloud-config.
	const pinnedUserData = gameServerVmUserData(
		stagePlan.vm.host,
		floatingIpv4,
		HOST_KEY
	);
	const envFile = renderEnvFile(stagePlan.agentEnv);
	return { envFile, inputs, pinnedUserData, stackEnv, stagePlan, userData };
};

describe("boot contract (v6 M11): cloud-init × game × plan → agent config", () => {
	test("covers every game, every plan and both Static IP modes", () => {
		expect(cases.length).toBe(GAME_LIST.length * PLAN_LIST.length * 2);
		expect(cases.length).toBeGreaterThan(0);
	});

	test.each(
		cases.map((bootCase) => [
			`${bootCase.gameId} × ${bootCase.planId} × static IP ${bootCase.stableIp ? "on" : "off"}`,
			bootCase,
		])
	)("%s", (_name, bootCase) => {
		const { envFile, inputs, pinnedUserData, stackEnv, stagePlan, userData } =
			renderBoot(bootCase);

		// The agent env file round-trips through systemd quoting unchanged.
		const unitEnv = parseEnvFile(envFile);
		expect(unitEnv).toEqual(stagePlan.agentEnv as Record<string, string>);

		// ... and the agent accepts it as the production unit runs it.
		const config = parseAgentConfig({
			...unitEnv,
			HOST: "0.0.0.0",
			NODE_ENV: "production",
		});
		expect(config.serverId).toBe(stackEnv.GS_SERVER_ID);
		expect(config.token).toBe(stackEnv.GS_AGENT_TOKEN);
		expect(tunnelUrl(config.controlPlaneUrl, AGENT_CONNECT_PATH)).toBe(
			`wss://api.example.com${AGENT_CONNECT_PATH}`
		);
		expect(config.runtime).toBe("docker");
		expect(config.processCommand).toBeNull();
		expect(config.e2ePidFile).toBeNull();
		// Game data and backups live on the Volume the stack mounts.
		expect(config.dataDir.startsWith(`${AGENT_VOLUME_MOUNT_PATH}/`)).toBe(true);
		expect(config.backupDir.startsWith(`${AGENT_VOLUME_MOUNT_PATH}/`)).toBe(
			true
		);
		expect(config.dataDir).not.toBe(config.backupDir);
		// The state dir is the one cloud-init creates root-only on the root disk.
		expect(config.stateDir).toBe(DEFAULT_STATE_DIR);
		expect(userData).toContain(`mkdir -p ${DEFAULT_STATE_DIR}\n`);
		expect(userData).toContain(`chmod 700 ${DEFAULT_STATE_DIR}\n`);
		// v3 H5: the agent refuses digest-less images, so the catalog image
		// cloud-init pre-pulls must be digest-pinned.
		expect(config.requireImageDigest).toBe(true);
		expect(inputs.game.image).toMatch(DIGEST_PINNED);
		expect(userData).toContain(`docker pull ${inputs.game.image}`);

		// The launcher (apps/agent/src/service.ts) relies on what cloud-init
		// installs: the egress unit it starts and the pinned Bun installer.
		expect(userData).toContain(
			`cat > /etc/systemd/system/${EGRESS_UNIT} <<'UNIT'`
		);
		expect(userData).toContain(`EnvironmentFile=-${EGRESS_ENV_PATH}`);
		expect(BUN_INSTALLER).toBe(BUN_INSTALLER_PATH);
		expect(userData).toContain(`retry ${BUN_INSTALLER}\n`);

		// v6 H1: the SNAT env appears exactly when the Static IP is on.
		expect(Boolean(stagePlan.floatingIp)).toBe(bootCase.stableIp);
		const egressEnv = parsePlainEnv(heredoc(userData, "EGRESSENV"));
		if (bootCase.stableIp) {
			expect(egressEnv[SNAT_ENV_KEY]).toBe(FLOATING_IPV4);
			// v6 M2: the address is live before alchemy-egress first runs.
			expect(userData.indexOf("ip addr replace")).toBeGreaterThan(-1);
			expect(userData.indexOf("ip addr replace")).toBeLessThan(
				userData.indexOf(`systemctl start ${EGRESS_UNIT}`)
			);
		} else {
			expect(egressEnv).not.toHaveProperty(SNAT_ENV_KEY);
			expect(userData).not.toContain("ip addr replace");
		}
		expect(egressEnv.ALCHEMY_ALLOW_SMTP).toBe("0");

		expect(Buffer.byteLength(userData)).toBeLessThan(MAX_USER_DATA_BYTES);

		// v7 L5 host-key mode: cloud-init writes exactly the same script and
		// runs it from runcmd; the document Alchemy sends still fits.
		const cloudConfig = YAML.parse(pinnedUserData) as {
			runcmd: string[][];
			ssh_keys: { ed25519_public: string };
			write_files: { content: string; path: string; permissions: string }[];
		};
		expect(cloudConfig.write_files).toHaveLength(1);
		expect(cloudConfig.write_files[0]?.content).toBe(userData);
		expect(cloudConfig.write_files[0]?.path).toBe(HOST_KEY_BOOT_SCRIPT_PATH);
		expect(cloudConfig.write_files[0]?.permissions).toBe("0700");
		expect(cloudConfig.runcmd).toEqual([
			["/bin/bash", HOST_KEY_BOOT_SCRIPT_PATH],
		]);
		expect(cloudConfig.ssh_keys.ed25519_public).toBe(HOST_KEY.publicLine);
		expect(Buffer.byteLength(composeUserData(pinnedUserData))).toBeLessThan(
			MAX_USER_DATA_BYTES
		);
	});

	test("every distinct first-boot script is valid bash", () => {
		const [plan] = PLAN_LIST;
		if (!plan) {
			throw new Error("no plans");
		}
		const scripts = new Set<string>();
		for (const game of GAME_LIST) {
			for (const stableIp of [true, false]) {
				scripts.add(
					renderBoot({ gameId: game.id, planId: plan.id, stableIp }).userData
				);
			}
		}
		// The plan never reaches the script (only the VM type), so these are
		// all the distinct scripts of the matrix.
		for (const bootCase of cases) {
			expect(scripts.has(renderBoot(bootCase).userData)).toBe(true);
		}
		for (const script of scripts) {
			expect(bashParses(script)).toBe(true);
		}
	});
});
