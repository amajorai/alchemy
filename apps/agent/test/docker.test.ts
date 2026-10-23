import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	GAME_NETWORK_BRIDGE_INTERFACE,
	GAME_NETWORK_NAME,
	GAME_NETWORK_SUBNET,
	type GameRuntimeConfig,
	GameRuntimeConfigSchema,
} from "@alchemy/shared/protocol";
import {
	buildRunArgs,
	configHash,
	DockerDriver,
	hardeningArgs,
	NETWORK_CREATE_ARGS,
	publishArg,
} from "../src/runtime/docker";
import { tempDir } from "./helpers";

const DIGEST = `sha256:${"a".repeat(64)}`;

function config(overrides: Partial<GameRuntimeConfig> = {}): GameRuntimeConfig {
	return GameRuntimeConfigSchema.parse({
		autoStart: true,
		cpuLimit: 2,
		dataMountPath: "/data",
		env: { EULA: "TRUE" },
		fileOwner: "1000:1000",
		gameId: "minecraft-java",
		image: "itzg/minecraft-server:latest",
		memoryLimitMb: 4096,
		ports: [
			{ port: 25_565, protocol: "tcp" },
			{ port: 25_575, protocol: "tcp", public: false },
		],
		query: "minecraft",
		startedPattern: "Done",
		stopCommand: "stop",
		...overrides,
	});
}

/** The values following each occurrence of `flag`. */
function valuesOf(args: string[], flag: string): string[] {
	return args.flatMap((arg, i) => (arg === flag ? [args[i + 1] ?? ""] : []));
}

describe("hardened docker run args (v3 H2)", () => {
	test("drop every capability, add back the catalog set, forbid privilege gain", () => {
		const args = buildRunArgs(config(), {
			dataDir: "/mnt/gamevol/data",
			hash: "h",
		});
		expect(valuesOf(args, "--cap-drop")).toEqual(["ALL"]);
		expect(valuesOf(args, "--cap-add")).toEqual([
			"CHOWN",
			"SETUID",
			"SETGID",
			"DAC_OVERRIDE",
			"FOWNER",
		]);
		expect(valuesOf(args, "--security-opt")).toEqual([
			"no-new-privileges:true",
		]);
		expect(valuesOf(args, "--pids-limit")).toEqual(["2048"]);
		expect(valuesOf(args, "--ulimit")).toEqual([
			"nofile=65536:65536",
			"nproc=4096",
		]);
		expect(valuesOf(args, "--tmpfs")).toEqual([
			"/tmp:rw,nosuid,nodev,size=512m",
		]);
		expect(valuesOf(args, "--network")).toEqual([GAME_NETWORK_NAME]);
		expect(valuesOf(args, "--volume")).toEqual(["/mnt/gamevol/data:/data"]);
		// The image is the last argument, after every flag.
		expect(args.at(-1)).toBe("itzg/minecraft-server:latest");
	});

	test("per-game capabilities and pids limit come from the runtime config", () => {
		const args = hardeningArgs({
			capAdd: ["NET_BIND_SERVICE"],
			pidsLimit: 512,
		});
		expect(valuesOf(args, "--cap-add")).toEqual(["NET_BIND_SERVICE"]);
		expect(valuesOf(args, "--pids-limit")).toEqual(["512"]);
	});

	test("non-public ports are published on loopback only", () => {
		expect(publishArg({ port: 25_565, protocol: "tcp", public: true })).toBe(
			"25565:25565/tcp"
		);
		expect(publishArg({ port: 25_575, protocol: "tcp", public: false })).toBe(
			"127.0.0.1:25575:25575/tcp"
		);
		const args = buildRunArgs(config(), { dataDir: "/d", hash: "h" });
		expect(valuesOf(args, "--publish")).toEqual([
			"25565:25565/tcp",
			"127.0.0.1:25575:25575/tcp",
		]);
	});

	test("configs from pre-v3 control planes keep every port public", () => {
		const legacy = GameRuntimeConfigSchema.parse({
			autoStart: true,
			cpuLimit: 1,
			dataMountPath: "/data",
			env: {},
			fileOwner: "1000:1000",
			gameId: "minecraft-java",
			image: "img",
			memoryLimitMb: 0,
			ports: [{ port: 25_575, protocol: "tcp" }],
			query: "minecraft",
			startedPattern: "",
			stopCommand: "stop",
		});
		const args = buildRunArgs(legacy, { dataDir: "/d", hash: "h" });
		expect(valuesOf(args, "--publish")).toEqual(["25575:25575/tcp"]);
		expect(valuesOf(args, "--cap-drop")).toEqual(["ALL"]);
	});

	test("the config hash covers every hardening setting", () => {
		const base = configHash(config(), "/d");
		expect(configHash(config(), "/d")).toBe(base);
		expect(
			configHash(config({ container: { capAdd: [], pidsLimit: 2048 } }), "/d")
		).not.toBe(base);
		expect(
			configHash(
				config({ container: { capAdd: ["CHOWN"], pidsLimit: 4096 } }),
				"/d"
			)
		).not.toBe(base);
		expect(
			configHash(
				config({
					ports: [
						{ port: 25_565, protocol: "tcp", public: true },
						{ port: 25_575, protocol: "tcp", public: true },
					],
				}),
				"/d"
			)
		).not.toBe(base);
	});

	test("the game network disables inter-container traffic on a named bridge", () => {
		expect(NETWORK_CREATE_ARGS).toContain(
			"com.docker.network.bridge.enable_icc=false"
		);
		expect(NETWORK_CREATE_ARGS).toContain(
			`com.docker.network.bridge.name=${GAME_NETWORK_BRIDGE_INTERFACE}`
		);
		expect(NETWORK_CREATE_ARGS).toContain(GAME_NETWORK_SUBNET);
		expect(NETWORK_CREATE_ARGS.at(-1)).toBe(GAME_NETWORK_NAME);
	});
});

describe("image pinning (v3 H5)", () => {
	let dir = "";
	let cleanup: () => Promise<void> = async () => undefined;

	beforeEach(async () => {
		const t = await tempDir();
		({ cleanup, dir } = t);
	});
	afterEach(async () => {
		await cleanup();
	});

	/** A fake `docker` whose pull always fails and whose image inspect succeeds. */
	async function offlineDocker(): Promise<string> {
		const path = join(dir, "docker");
		await writeFile(
			path,
			[
				"#!/bin/sh",
				`echo "$@" >> "${join(dir, "calls")}"`,
				'if [ "$1" = "pull" ]; then echo "registry unreachable" >&2; exit 1; fi',
				"exit 0",
				"",
			].join("\n")
		);
		await chmod(path, 0o755);
		return path;
	}

	const install = (driver: DockerDriver, image: string) =>
		driver.install(
			config({ image }),
			() => undefined,
			new AbortController().signal
		);

	test("production refuses images without a digest before pulling", async () => {
		const docker = await offlineDocker();
		const driver = new DockerDriver({
			dataDir: dir,
			docker,
			requireImageDigest: true,
		});
		const error = await install(driver, "itzg/minecraft-server:latest").catch(
			(e: unknown) => e
		);
		expect((error as { code?: string }).code).toBe("invalid_params");
		expect(await Bun.file(join(dir, "calls")).exists()).toBe(false);
	});

	test("production uses a cached copy only of a digest reference", async () => {
		const docker = await offlineDocker();
		const pinned = `itzg/minecraft-server@${DIGEST}`;
		const production = new DockerDriver({
			dataDir: dir,
			docker,
			requireImageDigest: true,
		});
		// A cached copy of a digest reference is the same content: usable.
		await install(production, pinned);
		const calls = await Bun.file(join(dir, "calls")).text();
		expect(calls).toContain(`image inspect ${pinned}`);
	});

	test("outside production a cached tag is still used when the pull fails", async () => {
		const docker = await offlineDocker();
		const driver = new DockerDriver({ dataDir: dir, docker });
		await install(driver, "itzg/minecraft-server:latest");
		const calls = await Bun.file(join(dir, "calls")).text();
		expect(calls).toContain("image inspect itzg/minecraft-server:latest");
	});
});
