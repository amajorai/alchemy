/**
 * v7 L5a/L5b: deterministic per-VM SSH host keys (cloud-config wrapper,
 * stack wiring) and the patched Alchemy SSH that pins them.
 */
import { describe, expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GameServerStackEnvSchema } from "@alchemy/shared/api";
import {
	HOST_KEY_FINGERPRINT_OUTPUT,
	HOST_KEY_MISMATCH_CODE,
	HOST_KEY_PUBLIC_OUTPUT,
	HostKeyFingerprintSchema,
	INFRA_HOST_KEYS_ENV,
} from "@alchemy/shared/fleet";
import { GAME_LIST } from "@alchemy/shared/games";
import { PLAN_LIST } from "@alchemy/shared/plans";
import { layer as bunServices } from "@effect/platform-bun/BunServices";
import { composeUserData } from "alchemy/Hetzner/Server";
import {
	HOST_KEY_ALIAS,
	HOST_KEY_MISMATCH_PREFIX,
	openSshClient,
	parseHostPublicKey,
	sshArgs,
} from "alchemy/Hetzner/Ssh";
import { spawnSync, YAML } from "bun";
import { Effect } from "effect";
import ssh2 from "ssh2";

import { controlPlaneUserData, wakerUserData } from "../src/cloud-init";
import { GAME_SERVER_OUTPUT_KEYS } from "../src/commands";
import {
	GAME_HOST_KEY_COMMENT,
	GAME_VM_ID,
	gameServerPlan,
	gameServerVmProps,
	gameServerVmUserData,
	readGameServerInputs,
} from "../src/game-server";
import {
	deriveHostKeySeed,
	firstBootUserData,
	GAME_HOST_KEYS_ENV,
	HOST_KEY_BOOT_SCRIPT_PATH,
	hostKeyFromSeed,
	hostKeysEnabled,
	withHostKey,
} from "../src/host-keys";

const ROOT = join(import.meta.dir, "../../..");
/** Hetzner's limit on user data (Alchemy enforces it on the composed document). */
const MAX_USER_DATA_BYTES = 32 * 1024;
const SEED_A = "11".repeat(32);
const SEED_B = "22".repeat(32);
const FLOATING_IPV4 = "203.0.113.7";
const PUBLIC_LINE = /^ssh-ed25519 [A-Za-z0-9+/=]+ alchemy-test$/;
const SEED_HEX = /^[0-9a-f]{64}$/;

const hasCommand = (name: string): boolean =>
	spawnSync(["sh", "-c", `command -v ${name}`]).exitCode === 0;

const scratch = (): string => mkdtempSync(join(tmpdir(), "alchemy-hostkey-"));

const gameEnv = (overrides: Record<string, string> = {}) => ({
	GS_AGENT_TOKEN: "t".repeat(43),
	GS_CONTROL_PLANE_URL: "https://api.example.com",
	GS_GAME_ID: "minecraft-java",
	GS_LOCATION: "nbg1",
	GS_PLAN_ID: "spark",
	GS_RUNNING: "true",
	GS_SERVER_ID: "507f1f77bcf86cd799439011",
	GS_SLUG: "s-507f1f77",
	...overrides,
});

describe("L5a host key derivation", () => {
	test("is deterministic and matches HostKeyFingerprintSchema", () => {
		const a = hostKeyFromSeed(SEED_A, "alchemy-test");
		expect(hostKeyFromSeed(SEED_A, "alchemy-test")).toEqual(a);
		expect(HostKeyFingerprintSchema.safeParse(a.fingerprint).success).toBe(
			true
		);
		expect(a.publicLine).toMatch(PUBLIC_LINE);
		expect(
			a.privateOpenSsh.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n")
		).toBe(true);
		const b = hostKeyFromSeed(SEED_B, "alchemy-test");
		expect(b.fingerprint).not.toBe(a.fingerprint);
		expect(() => hostKeyFromSeed("xyz", "c")).toThrow();
		expect(() => hostKeyFromSeed(SEED_A, "has space")).toThrow();
	});

	test("the OpenSSH encoding round-trips (ssh-keygen, else ssh2)", () => {
		const key = hostKeyFromSeed(SEED_A, "alchemy-test");
		const parsed = ssh2.utils.parseKey(key.privateOpenSsh);
		if (parsed instanceof Error || Array.isArray(parsed)) {
			throw new Error("ssh2 could not parse the private key");
		}
		const blob = parsed.getPublicSSH();
		expect(key.publicLine.split(" ")[1]).toBe(blob.toString("base64"));
		// The private key is a real ed25519 key that signs and verifies.
		const signature = parsed.sign(Buffer.from("probe"));
		expect(signature).not.toBeInstanceOf(Error);
		expect(parsed.verify(Buffer.from("probe"), signature as Buffer)).toBe(true);
		if (hasCommand("ssh-keygen")) {
			const file = join(scratch(), "key");
			writeFileSync(file, key.privateOpenSsh, { mode: 0o600 });
			const pub = spawnSync(["ssh-keygen", "-y", "-f", file]);
			expect(pub.stdout.toString().trim()).toBe(key.publicLine);
			const fingerprint = spawnSync(["ssh-keygen", "-lf", file]);
			expect(fingerprint.stdout.toString()).toContain(key.fingerprint);
		} else {
			// Not an OpenSSH PEM node can read; check the raw seed instead.
			expect(() =>
				createPrivateKey({
					format: "der",
					key: Buffer.concat([
						Buffer.from("302e020100300506032b657004220420", "hex"),
						Buffer.from(SEED_A, "hex"),
					]),
					type: "pkcs8",
				})
			).not.toThrow();
		}
	});

	test("every VM of a stack gets its own key from the one seed", () => {
		const control = deriveHostKeySeed(SEED_A, "control");
		const waker = deriveHostKeySeed(SEED_A, "Waker-nbg1");
		expect(control).toMatch(SEED_HEX);
		expect(control).not.toBe(waker);
		expect(deriveHostKeySeed(SEED_A, "control")).toBe(control);
		expect(deriveHostKeySeed(SEED_B, "control")).not.toBe(control);
	});

	test("the switches", () => {
		expect(hostKeysEnabled({})).toBe(false);
		expect(hostKeysEnabled({ [INFRA_HOST_KEYS_ENV]: "1" })).toBe(true);
		expect(hostKeysEnabled({ [INFRA_HOST_KEYS_ENV]: "true" })).toBe(false);
		expect(hostKeysEnabled({ GS_HOST_KEYS: "1" }, GAME_HOST_KEYS_ENV)).toBe(
			true
		);
		expect(
			GameServerStackEnvSchema.shape.GS_HOST_KEYS.safeParse("1").success
		).toBe(true);
	});
});

describe("L5a cloud-config wrapper", () => {
	const key = hostKeyFromSeed(SEED_A, GAME_HOST_KEY_COMMENT);
	const script =
		"#!/bin/bash\nset -uo pipefail\n\necho 'a: b' # c\n  indented\n";

	test("shape: host key only, the script as a 0700 file, run by runcmd", () => {
		const doc = withHostKey(script, key);
		expect(doc.startsWith("#cloud-config\n")).toBe(true);
		const parsed = YAML.parse(doc) as Record<string, unknown>;
		expect(parsed).toEqual({
			runcmd: [["/bin/bash", HOST_KEY_BOOT_SCRIPT_PATH]],
			ssh_deletekeys: true,
			ssh_genkeytypes: [],
			ssh_keys: {
				ed25519_private: key.privateOpenSsh,
				ed25519_public: key.publicLine,
			},
			write_files: [
				{
					content: script,
					owner: "root:root",
					path: HOST_KEY_BOOT_SCRIPT_PATH,
					permissions: "0700",
				},
			],
		});
	});

	test("disabled keeps today's bytes exactly", () => {
		expect(firstBootUserData(script, undefined)).toBe(script);
		const { host } = gameServerVmProps(readGameServerInputs(gameEnv()));
		expect(gameServerVmUserData(host, FLOATING_IPV4)).toBe(
			gameServerVmUserData(host, FLOATING_IPV4, undefined)
		);
		expect(gameServerVmUserData(host, FLOATING_IPV4)).toStartWith(
			"#!/bin/bash"
		);
	});

	test("refuses a non-script or a control character", () => {
		expect(() => withHostKey("echo hi", key)).toThrow();
		expect(() => withHostKey("#!/bin/bash\necho \u0001\n", key)).toThrow();
	});

	test("waker and control-plane scripts wrap and parse", () => {
		for (const text of [
			wakerUserData(),
			wakerUserData({ authorizedKeys: ["ssh-ed25519 AAAAC3Nza op"] }),
			controlPlaneUserData(),
		]) {
			const parsed = YAML.parse(withHostKey(text, key)) as {
				write_files: { content: string }[];
			};
			expect(parsed.write_files[0]?.content).toBe(text);
		}
	});

	test("the largest game × plan document with a host key fits 32 KiB", () => {
		let largest = 0;
		for (const game of GAME_LIST) {
			for (const plan of PLAN_LIST) {
				const [location] = plan.locations;
				if (!location) {
					continue;
				}
				const inputs = readGameServerInputs(
					gameEnv({
						GS_ALLOW_SMTP: "1",
						GS_GAME_ID: game.id,
						GS_HOST_KEYS: "1",
						GS_LOCATION: location,
						GS_PLAN_ID: plan.id,
						GS_SSH_KEYS: [
							`ssh-ed25519 ${"A".repeat(68)} operator-one@example.com`,
							`ssh-ed25519 ${"B".repeat(68)} operator-two@example.com`,
						].join(","),
						GS_USERNS_REMAP: "1",
					})
				);
				const { host } = gameServerVmProps(inputs);
				const doc = composeUserData(
					gameServerVmUserData(host, FLOATING_IPV4, key)
				);
				largest = Math.max(largest, Buffer.byteLength(doc));
			}
		}
		expect(largest).toBeGreaterThan(0);
		expect(largest).toBeLessThan(MAX_USER_DATA_BYTES);
	});
});

describe("L5a stack wiring", () => {
	test("GS_HOST_KEYS reaches the stage plan; outputs are declared", () => {
		expect(readGameServerInputs(gameEnv()).options.hostKeys).toBe(false);
		const on = readGameServerInputs(gameEnv({ GS_HOST_KEYS: "1" }));
		expect(on.options.hostKeys).toBe(true);
		expect(gameServerPlan(on).hostKeys).toBe(true);
		// Hibernated stacks keep the seed (the plan flag does not depend on GS_RUNNING).
		expect(
			gameServerPlan(
				readGameServerInputs(
					gameEnv({ GS_HOST_KEYS: "1", GS_RUNNING: "false" })
				)
			).hostKeys
		).toBe(true);
		expect(GAME_SERVER_OUTPUT_KEYS).toContain(HOST_KEY_FINGERPRINT_OUTPUT);
		expect(GAME_SERVER_OUTPUT_KEYS).toContain(HOST_KEY_PUBLIC_OUTPUT);
		expect(GAME_VM_ID).toBe("Vm");
	});

	test("every pinned deploy passes hostPublicKey (source check)", () => {
		const src = (file: string) =>
			readFileSync(join(import.meta.dir, "../src", file), "utf8");
		expect(src("game-server.ts")).toContain("...hostPublicKeyOf(hostKey),");
		expect(src("wakers.ts")).toContain("...hostPublicKeyOf(hostKey),");
		expect(src("platform.ts").match(/\.\.\.pinControl,/g)).toHaveLength(3);
		expect(src("docs-site.ts")).toContain("hostPublicKey: props.hostPublicKey");
		for (const file of ["game-server.ts", "platform.ts", "customer-base.ts"]) {
			expect(src(file)).toContain(
				"providers: Layer.mergeAll(providers(), RandomProvider())"
			);
		}
	});
});

describe("L5b patched Alchemy SSH", () => {
	test("the patch is pinned to the installed alchemy version", () => {
		const pkg = JSON.parse(
			readFileSync(join(ROOT, "package.json"), "utf8")
		) as {
			patchedDependencies?: Record<string, string>;
		};
		const installed = (
			JSON.parse(
				readFileSync(
					join(import.meta.dir, "../node_modules/alchemy/package.json"),
					"utf8"
				)
			) as { version: string }
		).version;
		const patch = pkg.patchedDependencies?.[`alchemy@${installed}`];
		expect(patch).toBe(`patches/alchemy@${installed}.patch`);
		expect(existsSync(join(ROOT, patch as string))).toBe(true);
		// The patch is applied (bun install rewrote the package).
		expect(HOST_KEY_MISMATCH_PREFIX).toBe(`${HOST_KEY_MISMATCH_CODE}:`);
	});

	test("sshArgs: unpinned keeps the old flags; pinned checks strictly", () => {
		expect(sshArgs("/k")).toEqual([
			"-i",
			"/k",
			"-o",
			"StrictHostKeyChecking=no",
			"-o",
			"UserKnownHostsFile=/dev/null",
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=10",
			"-o",
			"LogLevel=ERROR",
		]);
		expect(
			sshArgs("/k", {
				keyType: "ssh-ed25519",
				knownHostsPath: "/d/known_hosts",
			})
		).toEqual([
			"-i",
			"/k",
			"-o",
			"StrictHostKeyChecking=yes",
			"-o",
			"UserKnownHostsFile=/d/known_hosts",
			"-o",
			"GlobalKnownHostsFile=/dev/null",
			"-o",
			`HostKeyAlias=${HOST_KEY_ALIAS}`,
			"-o",
			"HostKeyAlgorithms=ssh-ed25519",
			"-o",
			"UpdateHostKeys=no",
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=10",
			"-o",
			"LogLevel=ERROR",
		]);
	});

	test("parseHostPublicKey refuses anything but one key line", () => {
		const { publicLine } = hostKeyFromSeed(SEED_A, "c");
		expect(parseHostPublicKey(publicLine)).toEqual({
			line: publicLine,
			type: "ssh-ed25519",
		});
		expect(
			parseHostPublicKey(`${publicLine}\n* ssh-ed25519 AAAA`)
		).toBeUndefined();
		expect(parseHostPublicKey("not a key")).toBeUndefined();
	});

	// The ssh client has no port option, so the fake host listens on port 22
	// of a loopback alias: needs `ssh` and permission to bind port 22.
	const unprivilegedStart = Number(
		existsSync("/proc/sys/net/ipv4/ip_unprivileged_port_start")
			? readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")
			: "1024"
	);
	const canRunSsh =
		hasCommand("ssh") && (process.getuid?.() === 0 || unprivilegedStart <= 22);
	if (process.env.REQUIRE_SSH_TESTS === "1" && !canRunSsh) {
		throw new Error(
			"REQUIRE_SSH_TESTS=1 but ssh is missing or port 22 cannot be bound"
		);
	}

	test.skipIf(!canRunSsh)(
		"an ssh2 host with key A: pin B fails with host_key_mismatch, pin A succeeds",
		async () => {
			const hostA = hostKeyFromSeed(SEED_A, "host-a");
			const hostB = hostKeyFromSeed(SEED_B, "host-b");
			const client = hostKeyFromSeed("33".repeat(32), "deployer");
			const commands: string[] = [];
			const server = new ssh2.Server(
				{ hostKeys: [hostA.privateOpenSsh] },
				(connection) => {
					// A pinned client that rejects the host key drops the socket
					// mid-handshake (ECONNRESET): expected, not a test failure.
					connection.on("error", () => undefined);
					connection.on("authentication", (ctx) => ctx.accept());
					connection.on("ready", () => {
						connection.on("session", (acceptSession) => {
							acceptSession().on("exec", (acceptExec, _reject, info) => {
								commands.push(info.command);
								const stream = acceptExec();
								stream.write("ok\n");
								stream.exit(0);
								stream.end();
							});
						});
					});
				}
			);
			const host = "127.0.0.86";
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(22, host, () => resolve());
			});
			const run = (hostPublicKey: string) =>
				Effect.runPromise(
					Effect.gen(function* () {
						const session = yield* openSshClient({
							host,
							hostPublicKey,
							privateKey: client.privateOpenSsh,
						});
						const result = yield* session
							.exec("uname")
							.pipe(Effect.catch((error) => Effect.succeed(error)));
						yield* session.close;
						return result;
					}).pipe(Effect.scoped, Effect.provide(bunServices))
				);
			try {
				const mismatch = (await run(hostB.publicLine)) as { message?: string };
				expect(mismatch.message).toStartWith(HOST_KEY_MISMATCH_PREFIX);
				expect(mismatch.message).toContain("Host key verification failed");
				expect(commands).toEqual([]);

				const ok = (await run(hostA.publicLine)) as { stdout?: string };
				expect(ok.stdout).toBe("ok\n");
				expect(commands).toEqual(["uname"]);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
		30_000
	);
});
