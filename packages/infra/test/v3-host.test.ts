import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	chownSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ensureEgressPolicy, hardenUnitDir } from "@alchemy/agent/service";
import { GAMES } from "@alchemy/shared/games";
import { spawnSync } from "bun";
import {
	buildBunBundle,
	bundleCacheKey,
	pruneBundleCache,
} from "../src/bun-bundle";
import {
	agentBuildId,
	BUILD_ID_LENGTH,
	sourceTreeHash,
} from "../src/bundle-hash";
import {
	APT_KEY_FINGERPRINTS,
	BUN_SHA256,
	BUN_VERSION,
	bunInstallerScript,
	controlPlaneUserData,
	dockerDaemonConfig,
	egressScript,
	gameServerUserData,
	SHELL_HELPERS,
	wakerUserData,
} from "../src/cloud-init";
import { buildGameServerCommand } from "../src/commands";
import { platformWarnings, readPlatformInputs } from "../src/platform";
import { PLATFORM_BUNDLE_CACHE_DIR } from "../src/platform-paths";
import {
	apiEnvFor,
	DEFAULT_PROVISIONER_DRAIN_MS,
	linkSharedEntries,
	migrateLegacyState,
	RELEASE_READY_MARKER,
	releasesToPrune,
	stopDropIn,
	supervisorStopTimeoutSec,
	switchCurrent,
} from "../src/platform-supervisor";

const repoRoot = resolve(import.meta.dir, "../../..");
const CURL_PIPE_SHELL = /curl[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/;
const HEX = /^[0-9a-f]+$/;

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** `bash -n`: the script parses. */
const expectValidBash = (script: string) => {
	const dir = tempDir("alchemy-bash-");
	const file = join(dir, "script.sh");
	writeFileSync(file, script);
	const result = spawnSync(["bash", "-n", file], { stderr: "pipe" });
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
};

/** The script body of a quoted heredoc `cat > <path> <<'<DELIM>'`. */
const heredoc = (script: string, delimiter: string): string => {
	const start = script.indexOf(`<<'${delimiter}'\n`);
	const end = script.indexOf(`\n${delimiter}\n`, start);
	expect(start).toBeGreaterThan(-1);
	return script.slice(start + delimiter.length + 5, end + 1);
};

const javaImage = GAMES["minecraft-java"].image;

describe("cloud-init (v3 H2/H4/H5)", () => {
	test("every first-boot script parses and never pipes curl into a shell", () => {
		for (const script of [
			gameServerUserData({ image: javaImage }),
			gameServerUserData({
				allowSmtp: true,
				floatingIpv4: "203.0.113.4",
				image: javaImage,
				usernsRemap: true,
			}),
			controlPlaneUserData(),
			wakerUserData(),
		]) {
			expectValidBash(script);
			expect(script).not.toMatch(CURL_PIPE_SHELL);
		}
		expectValidBash(egressScript());
		expectValidBash(bunInstallerScript());
	});

	test("Docker from its apt repo with a pinned key; daemon hardened", () => {
		const script = gameServerUserData({ image: javaImage });
		expect(script).toContain(
			`add_apt_key https://download.docker.com/linux/ubuntu/gpg ${APT_KEY_FINGERPRINTS.docker}`
		);
		const daemon = JSON.parse(heredoc(script, "DOCKERD"));
		expect(daemon).toMatchObject({
			icc: false,
			"live-restore": true,
			"no-new-privileges": true,
		});
		expect(daemon["userns-remap"]).toBeUndefined();
		// The daemon config is written before the engine is installed.
		expect(script.indexOf("daemon.json")).toBeLessThan(
			script.indexOf("apt_install docker-ce")
		);
		expect(dockerDaemonConfig({ usernsRemap: true })["userns-remap"]).toBe(
			"default"
		);
		const remapped = gameServerUserData({
			image: javaImage,
			usernsRemap: true,
		});
		expect(JSON.parse(heredoc(remapped, "DOCKERD"))["userns-remap"]).toBe(
			"default"
		);
	});

	test("Bun from a pinned zip with a SHA-256 check on every VM", () => {
		const installer = bunInstallerScript();
		expect(installer).toContain(`BUN_VERSION=${BUN_VERSION}`);
		expect(installer).toContain(BUN_SHA256.x64);
		expect(installer).toContain(BUN_SHA256.aarch64);
		expect(installer).toContain("sha256sum -c -");
		expect(installer).toContain(
			"https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-$ARCH.zip"
		);
		for (const script of [
			gameServerUserData({ image: javaImage }),
			controlPlaneUserData(),
			wakerUserData(),
		]) {
			expect(script).toContain("retry /usr/local/sbin/alchemy-install-bun");
			expect(heredoc(script, "BUNINSTALLER")).toBe(installer);
		}
		expect(controlPlaneUserData()).toContain(APT_KEY_FINGERPRINTS.caddy);
	});

	test("egress policy: metadata, host addresses, SMTP, connection rate", () => {
		const blocked = gameServerUserData({ image: javaImage });
		const egress = heredoc(blocked, "EGRESS");
		expect(egress).toBe(egressScript());
		expect(egress).toContain(
			'll_rule="-A ALCHEMY-EGRESS -d $link_local -j ALCHEMY-DROP"'
		);
		expect(egress).toContain("apply iptables 169.254.0.0/16");
		expect(egress).toContain("--dports 25,465,587 -j ALCHEMY-DROP");
		expect(egress).toContain(
			"--hashlimit-above 200/second --hashlimit-burst 1000"
		);
		expect(egress).toContain('-I DOCKER-USER 1 -i "$iface" -j ALCHEMY-EGRESS');
		expect(egress).toContain('-I INPUT 1 -i "$iface" -j ALCHEMY-HOST');
		expect(egress).toContain('--log-prefix "alchemy-egress drop: "');
		expect(egress).toContain("com.docker.network.bridge.enable_icc=false");
		expect(heredoc(blocked, "EGRESSENV")).toBe("ALCHEMY_ALLOW_SMTP=0\n");
		const allowed = gameServerUserData({ allowSmtp: true, image: javaImage });
		expect(heredoc(allowed, "EGRESSENV")).toBe("ALCHEMY_ALLOW_SMTP=1\n");
		expect(blocked).toContain("systemctl start alchemy-egress.service");
		expect(blocked).toContain("OnUnitActiveSec=5min");
		// Applied before the agent can start a container.
		expect(blocked.indexOf("alchemy-egress.service")).toBeLessThan(
			blocked.indexOf("docker pull")
		);
	});

	test("egress chains are rebuilt atomically with iptables-restore --noflush", () => {
		const egress = egressScript();
		expect(egress).toContain('-restore" -w --noflush <<RULES || return 1');
		for (const chain of ["ALCHEMY-DROP", "ALCHEMY-EGRESS", "ALCHEMY-HOST"]) {
			expect(egress).toContain(`:${chain} - [0:0]`);
		}
		expect(egress).not.toContain("-F ALCHEMY-");
		expect(egress).not.toContain('-F "$chain"');
		expect(egress).not.toContain('-N "$chain"');
	});

	const runEgressScript = (options: {
		allowSmtp?: boolean;
		jumpPresent?: boolean;
		restoreFails?: boolean;
	}) => {
		const dir = tempDir("alchemy-egress-");
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const calls = join(dir, "calls.log");
		const restoreInput = join(dir, "restore.txt");
		const stub = (name: string, body: string) => {
			writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, {
				mode: 0o755,
			});
		};
		stub(
			"docker",
			`case "$1 $2" in
  "network inspect") case "$*" in *Options*) echo alchemy0 ;; esac ;;
esac
exit 0`
		);
		const jumpCheck = options.jumpPresent === false ? "exit 1" : "exit 0";
		stub(
			"iptables",
			`echo "iptables $*" >> "${calls}"
case "$*" in *"-C DOCKER-USER -i alchemy0"*) ${jumpCheck} ;; esac
exit 0`
		);
		stub(
			"iptables-restore",
			`cat >> "${restoreInput}"; exit ${options.restoreFails ? 1 : 0}`
		);
		// Never touch the real IPv6 firewall of the machine running the tests.
		stub("ip6tables", "exit 0");
		stub("ip6tables-restore", "cat > /dev/null; exit 0");
		const script = join(dir, "alchemy-egress");
		writeFileSync(script, egressScript(), { mode: 0o755 });
		const result = spawnSync(["bash", script], {
			env: {
				ALCHEMY_ALLOW_SMTP: options.allowSmtp ? "1" : "0",
				PATH: `${bin}:/usr/bin:/bin`,
			},
		});
		const read = (path: string) => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return "";
			}
		};
		return {
			calls: read(calls),
			exitCode: result.exitCode,
			restore: read(restoreInput),
		};
	};

	test("egress script loads one restore transaction and attaches the jumps", () => {
		const run = runEgressScript({});
		expect(run.exitCode).toBe(0);
		expect(run.restore.startsWith("*filter\n:ALCHEMY-DROP - [0:0]\n")).toBe(
			true
		);
		expect(run.restore).toContain(
			"-A ALCHEMY-EGRESS -d 169.254.0.0/16 -j ALCHEMY-DROP"
		);
		expect(run.restore).toContain("--dports 25,465,587 -j ALCHEMY-DROP");
		expect(run.restore.trimEnd().endsWith("COMMIT")).toBe(true);
		expect(run.calls).not.toContain(" -F ");
		expect(run.calls).toContain("-C DOCKER-USER -i alchemy0 -j ALCHEMY-EGRESS");
		expect(runEgressScript({ allowSmtp: true }).restore).not.toContain(
			"--dports 25,465,587"
		);
	});

	test("egress script fails when the restore or the bridge jump fails", () => {
		const restoreFailed = runEgressScript({ restoreFails: true });
		expect(restoreFailed.exitCode).toBe(1);
		// Nothing is attached to chains that were never committed.
		expect(restoreFailed.calls).not.toContain("-I DOCKER-USER");
		expect(runEgressScript({ jumpPresent: false }).exitCode).toBe(1);
	});

	test("add_apt_key only trusts the pinned primary key", () => {
		const home = tempDir("alchemy-gpg-");
		chmodSync(home, 0o700);
		const env = { ...process.env, GNUPGHOME: home };
		const gen = spawnSync(
			[
				"gpg",
				"--batch",
				"--passphrase",
				"",
				"--quick-gen-key",
				"test@example.invalid",
				"ed25519",
				"sign",
				"never",
			],
			{ env, stderr: "pipe" }
		);
		expect(gen.exitCode).toBe(0);
		const key = join(home, "key.asc");
		const exported = spawnSync(["gpg", "--armor", "--export"], { env });
		writeFileSync(key, exported.stdout);
		const listing = spawnSync(
			["gpg", "--with-colons", "--fingerprint", "test@example.invalid"],
			{ env }
		).stdout.toString();
		const fingerprint =
			listing
				.split("\n")
				.find((line) => line.startsWith("fpr"))
				?.split(":")[9] ?? "";
		const run = (pinned: string) => {
			const keyring = join(home, `keyring-${pinned.slice(0, 4)}.gpg`);
			const script = `${SHELL_HELPERS}
curl() { local out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && { out="$2"; shift; }; shift; done; cp ${JSON.stringify(key)} "$out"; }
function sleep { :; } # retry backoff is a no-op here (no real waiting)
add_apt_key https://example.invalid/key.asc ${pinned} ${JSON.stringify(keyring)}
`;
			const result = spawnSync(["bash", "-c", script], {
				env,
				stderr: "pipe",
				stdout: "pipe",
			});
			return { code: result.exitCode, keyring };
		};
		const good = run(fingerprint);
		expect(good.code).toBe(0);
		expect(existsSync(good.keyring)).toBe(true);
		const bad = run("0".repeat(40));
		expect(bad.code).toBe(1);
		expect(existsSync(bad.keyring)).toBe(false);
	});

	test("the game-server agent env refuses digest-less images (H5)", () => {
		const source = readFileSync(
			join(import.meta.dir, "../src/game-server.ts"),
			"utf8"
		);
		expect(source).toContain('AGENT_REQUIRE_IMAGE_DIGEST: "true",');
	});

	test("GS_ALLOW_SMTP / GS_USERNS_REMAP reach the user data; platform defaults are forwarded", () => {
		const source = readFileSync(
			join(import.meta.dir, "../src/game-server.ts"),
			"utf8"
		);
		expect(source).toContain('allowSmtp: env.GS_ALLOW_SMTP === "1"');
		expect(source).toContain('usernsRemap: env.GS_USERNS_REMAP === "1"');
		const saved = { ...process.env };
		try {
			process.env.GS_ALLOW_SMTP = "1";
			process.env.ALCHEMY_BUNDLE_CACHE = "/tmp/cache";
			const base = {
				GS_AGENT_TOKEN: "a".repeat(40),
				GS_CONTROL_PLANE_URL: "https://api.example.com",
				GS_GAME_ID: "cs2",
				GS_LOCATION: "fsn1",
				GS_PLAN_ID: "ember",
				GS_RUNNING: "true",
				GS_SERVER_ID: "s1",
				GS_SLUG: "cs2-abc123",
			} as const;
			const command = (env: Record<string, string>) =>
				buildGameServerCommand("deploy", {
					env: { ...base, ...env },
					hcloudToken: "tok",
					repoRoot,
					stage: "gs-x1",
				}).env;
			expect(command({}).GS_ALLOW_SMTP).toBe("1");
			expect(command({}).ALCHEMY_BUNDLE_CACHE).toBe("/tmp/cache");
			// The server's own value wins over the platform default.
			expect(command({ GS_ALLOW_SMTP: "0" }).GS_ALLOW_SMTP).toBe("0");
		} finally {
			for (const key of ["GS_ALLOW_SMTP", "ALCHEMY_BUNDLE_CACHE"]) {
				if (saved[key] === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = saved[key];
				}
			}
		}
	});
});

describe("agent bundle build id + cache (v3 F4)", () => {
	const writeTree = (root: string, extra = "") => {
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "a.ts"), `export const a = 1;${extra}\n`);
		writeFileSync(join(root, "src", "a.test.ts"), "test file\n");
		writeFileSync(join(root, "package.json"), "{}\n");
	};

	test("the source hash is path-independent and ignores tests", () => {
		const one = tempDir("alchemy-hash-a-");
		const two = tempDir("alchemy-hash-b-");
		writeTree(one);
		writeTree(two);
		const hash = (root: string) =>
			sourceTreeHash(["src", "package.json"], { repoRoot: root });
		expect(hash(one)).toBe(hash(two));
		writeFileSync(join(two, "src", "a.test.ts"), "changed test\n");
		expect(hash(one)).toBe(hash(two));
		writeTree(two, " // changed");
		expect(hash(one)).not.toBe(hash(two));
		expect(() => sourceTreeHash(["missing"], { repoRoot: one })).toThrow(
			"does not exist"
		);
	});

	test("agentBuildId is a stable short hex id of the agent sources", () => {
		const id = agentBuildId();
		expect(id).toHaveLength(BUILD_ID_LENGTH);
		expect(id).toMatch(HEX);
		expect(agentBuildId(repoRoot)).toBe(id);
	});

	test("bundles are cached by input hash and the build id is baked in", async () => {
		const dir = tempDir("alchemy-bundle-src-");
		const entry = join(dir, "entry.ts");
		writeFileSync(entry, "console.log(process.env.AGENT_BUILD_ID);\n");
		const cacheDir = join(dir, "cache");
		const options = {
			cacheDir,
			define: { "process.env.AGENT_BUILD_ID": JSON.stringify("build-123") },
			entry,
			fileName: "agent.js",
			inputHash: "hash-1",
			label: "agent",
			tempPrefix: "alchemy-test-",
		};
		const first = await buildBunBundle(options);
		expect(first).toBe(join(cacheDir, bundleCacheKey(options)));
		const output = join(first, "agent.js");
		expect(readFileSync(output, "utf8")).toContain('"build-123"');
		const builtAt = statSync(output).mtimeMs;
		// A hit reuses the cached file without building again.
		writeFileSync(entry, "throw new Error('must not rebuild');\n");
		expect(await buildBunBundle(options)).toBe(first);
		expect(statSync(output).mtimeMs).toBe(builtAt);
		// Different inputs or defines get their own entry.
		const other = await buildBunBundle({ ...options, inputHash: "hash-2" });
		expect(other).not.toBe(first);
		expect(bundleCacheKey(options)).not.toBe(
			bundleCacheKey({ ...options, define: {} })
		);
	});

	test("pruning keeps the newest entries and anything used recently", () => {
		const cacheDir = tempDir("alchemy-prune-");
		const now = Date.now();
		const day = 24 * 60 * 60 * 1000;
		for (let index = 0; index < 14; index += 1) {
			const path = join(cacheDir, `agent-${index}`);
			mkdirSync(path);
			const at = new Date(now - (index < 12 ? index * 1000 : 2 * day));
			utimesSync(path, at, at);
		}
		mkdirSync(join(cacheDir, "waker-old"));
		const removed = pruneBundleCache(cacheDir, "agent", now).map((path) =>
			path.slice(cacheDir.length + 1)
		);
		expect(removed.sort()).toEqual(["agent-12", "agent-13"]);
		expect(existsSync(join(cacheDir, "agent-10"))).toBe(true);
		expect(existsSync(join(cacheDir, "waker-old"))).toBe(true);
	});

	test("the agent bundle is only built while running", () => {
		const source = readFileSync(
			join(import.meta.dir, "../src/game-server.ts"),
			"utf8"
		);
		const build = source.indexOf("yield* buildAgentBundle");
		expect(build).toBeGreaterThan(source.indexOf("if (server) {"));
	});
});

describe("platform supervisor (v3 H12)", () => {
	const platformEnv = {
		BETTER_AUTH_SECRET: "s".repeat(32),
		DATABASE_URL: "mongodb://localhost/test",
		HCLOUD_TOKEN: "h",
		PLATFORM_DOMAIN: "example.com",
		PLATFORM_REPO_URL: "https://github.com/example/repo.git",
	};

	test("stop timeout = drain + 60 s, from PROVISIONER_DRAIN_MS", () => {
		expect(DEFAULT_PROVISIONER_DRAIN_MS).toBe(20 * 60_000);
		expect(readPlatformInputs(platformEnv).stopTimeoutSec).toBe(1260);
		expect(
			readPlatformInputs({ ...platformEnv, PROVISIONER_DRAIN_MS: "90000" })
				.stopTimeoutSec
		).toBe(150);
		expect(supervisorStopTimeoutSec(1500)).toBe(62);
		expect(() =>
			readPlatformInputs({ ...platformEnv, PROVISIONER_DRAIN_MS: "soon" })
		).toThrow("PROVISIONER_DRAIN_MS");
		expect(stopDropIn(1260)).toBe(
			"[Service]\nTimeoutStopSec=1260\nKillMode=mixed\n"
		);
		const source = readFileSync(
			join(import.meta.dir, "../src/platform.ts"),
			"utf8"
		);
		expect(source).toContain(
			"PLATFORM_STOP_TIMEOUT_SEC: String(inputs.stopTimeoutSec)"
		);
	});

	test("the API runs from the concrete release with the shared bundle cache", () => {
		const inputs = readPlatformInputs(platformEnv);
		expect(inputs.apiEnv.ALCHEMY_REPO_ROOT).toBe("/mnt/platform/current");
		expect(inputs.apiEnv.ALCHEMY_BUNDLE_CACHE).toBe(PLATFORM_BUNDLE_CACHE_DIR);
		const encoded = Buffer.from(
			JSON.stringify({ ...inputs.apiEnv, EVLOG_TOKEN: "x" })
		).toString("base64");
		const env = apiEnvFor(encoded, "/mnt/platform/releases/abc");
		expect(env.ALCHEMY_REPO_ROOT).toBe("/mnt/platform/releases/abc");
		expect(env.EVLOG_TOKEN).toBe("x");
		expect(apiEnvFor("", "/r").ALCHEMY_BUNDLE_CACHE).toBe(
			PLATFORM_BUNDLE_CACHE_DIR
		);
	});

	test("EVLOG_* reaches the API; backup credentials do not", () => {
		const { apiEnv } = readPlatformInputs({
			...platformEnv,
			EVLOG_AXIOM_TOKEN: "evlog",
			PLATFORM_BACKUP_PASSWORD: "p".repeat(20),
			PLATFORM_BACKUP_S3_ACCESS_KEY_ID: "id",
			PLATFORM_BACKUP_S3_BUCKET: "bucket",
			PLATFORM_BACKUP_S3_ENDPOINT: "https://fsn1.your-objectstorage.com",
			PLATFORM_BACKUP_S3_SECRET_ACCESS_KEY: "secret",
		});
		expect(apiEnv.EVLOG_AXIOM_TOKEN).toBe("evlog");
		expect(Object.keys(apiEnv).some((key) => key.includes("BACKUP"))).toBe(
			false
		);
		expect(Object.values(apiEnv)).not.toContain("secret");
	});

	test("warns about a shared Hetzner project and unbacked local state", () => {
		expect(platformWarnings(platformEnv, null)).toHaveLength(2);
		const separate = {
			...platformEnv,
			ALCHEMY_STATE: "postgres",
			PROVISIONER_HCLOUD_TOKEN: "customer",
		};
		expect(platformWarnings(separate, null)).toEqual([]);
		expect(
			platformWarnings({ ...separate, PROVISIONER_HCLOUD_TOKEN: "h" }, null)[0]
		).toContain("PROVISIONER_HCLOUD_TOKEN");
	});

	test("legacy state moves to the shared dir; releases link it", () => {
		const root = tempDir("alchemy-platform-");
		const repo = join(root, "repo");
		const shared = join(root, "shared");
		mkdirSync(join(repo, ".alchemy", "state"), { recursive: true });
		writeFileSync(join(repo, ".alchemy", "state", "x.json"), "{}");
		expect(migrateLegacyState(repo, shared)).toEqual([".alchemy"]);
		expect(existsSync(join(shared, ".alchemy", "state", "x.json"))).toBe(true);
		expect(existsSync(join(shared, ".alchemy-local"))).toBe(true);
		expect(existsSync(join(repo, ".alchemy"))).toBe(false);
		// Idempotent, and an existing shared copy always wins.
		mkdirSync(join(repo, ".alchemy"));
		expect(migrateLegacyState(repo, shared)).toEqual([]);
		expect(existsSync(join(repo, ".alchemy"))).toBe(true);

		const release = join(root, "releases", "a".repeat(40));
		mkdirSync(join(release, ".alchemy-local"), { recursive: true });
		linkSharedEntries(release, shared);
		linkSharedEntries(release, shared);
		for (const entry of [".alchemy", ".alchemy-local"]) {
			expect(lstatSync(join(release, entry)).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(release, entry))).toBe(join(shared, entry));
		}
		expect(existsSync(join(release, ".alchemy", "state", "x.json"))).toBe(true);
	});

	test("current switches atomically; old releases are pruned", () => {
		const root = tempDir("alchemy-releases-");
		const releases = join(root, "releases");
		const names = ["r1", "r2", "r3", "r4", "r5"];
		names.forEach((name, index) => {
			const dir = join(releases, name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, RELEASE_READY_MARKER), `${name}\n`);
			const at = new Date(Date.now() - (names.length - index) * 60_000);
			utimesSync(dir, at, at);
		});
		mkdirSync(join(releases, ".staging-r6"));
		const current = join(root, "current");
		switchCurrent(join(releases, "r4"), current);
		switchCurrent(join(releases, "r5"), current);
		expect(readlinkSync(current)).toBe(join(releases, "r5"));
		expect(existsSync(`${current}.next`)).toBe(false);
		const pruned = releasesToPrune(releases, join(releases, "r1")).map((path) =>
			path.slice(releases.length + 1)
		);
		// Newest three stay; r1 is explicitly kept; staging leftovers go.
		expect(pruned.sort()).toEqual([".staging-r6", "r2"]);
		expect(releasesToPrune(join(root, "missing"), "x")).toEqual([]);
	});
});

describe("agent launcher hardening (v3 H3/H5)", () => {
	test("the unit dir and env file become root-only", () => {
		const dir = tempDir("alchemy-unit-");
		writeFileSync(join(dir, "env"), "AGENT_TOKEN=x\n");
		chmodSync(dir, 0o755);
		chmodSync(join(dir, "env"), 0o644);
		if (process.getuid?.() === 0) {
			hardenUnitDir(dir);
		} else {
			// Not root (CI runners): the files are ours, so the ownership check
			// refuses — but only after the modes were tightened.
			expect(() => hardenUnitDir(dir)).toThrow("not root");
		}
		expect(statSync(dir).mode % 0o1000).toBe(0o700);
		expect(statSync(join(dir, "env")).mode % 0o1000).toBe(0o600);
	});

	test("refuses to start when the env file is not owned by root", () => {
		if (process.getuid?.() !== 0) {
			// Ownership can only be changed (and asserted) as root.
			expect(process.getuid?.()).not.toBe(0);
			return;
		}
		const dir = tempDir("alchemy-unit-");
		writeFileSync(join(dir, "env"), "AGENT_TOKEN=x\n");
		chownSync(join(dir, "env"), 1000, 1000);
		expect(() => hardenUnitDir(dir)).toThrow("not root");
	});

	test("the launcher applies the egress policy before the agent runs", () => {
		const runs: string[][] = [];
		const deps = (status: number | null, exists = true) => ({
			exists: (path: string) =>
				exists && path === "/etc/systemd/system/alchemy-egress.service",
			run: (command: string, args: readonly string[]) => {
				runs.push([command, ...args]);
				return status;
			},
		});
		ensureEgressPolicy(deps(0));
		expect(runs).toEqual([["systemctl", "start", "alchemy-egress.service"]]);
		expect(() => ensureEgressPolicy(deps(1))).toThrow(
			"refusing to start the agent without the container egress policy"
		);
		expect(() => ensureEgressPolicy(deps(null))).toThrow("exit signal");
		// Hosts provisioned before H4 have no unit: nothing to apply.
		runs.length = 0;
		ensureEgressPolicy(deps(1, false));
		expect(runs).toEqual([]);
		const source = readFileSync(
			join(import.meta.dir, "../../../apps/agent/src/service.ts"),
			"utf8"
		);
		expect(source.indexOf("ensureEgressPolicy();")).toBeLessThan(
			source.indexOf("const bun = ensureBun();")
		);
	});

	test("the launchers never pipe curl into a shell", () => {
		for (const file of [
			"../../../apps/agent/src/service.ts",
			"../../../apps/waker/src/service.ts",
		]) {
			const source = readFileSync(join(import.meta.dir, file), "utf8");
			expect(source).not.toContain("bun.sh/install");
			expect(source).toContain("/usr/local/sbin/alchemy-install-bun");
		}
	});
});

describe("repo layout", () => {
	test("copying a tree keeps symlinks out of the hash walk", () => {
		const root = tempDir("alchemy-hash-links-");
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.ts"), "export {};\n");
		const before = sourceTreeHash(["src"], { repoRoot: root });
		const copy = tempDir("alchemy-hash-copy-");
		cpSync(join(root, "src"), join(copy, "src"), { recursive: true });
		symlinkSync(join(copy, "src", "a.ts"), join(copy, "src", "link"));
		expect(sourceTreeHash(["src"], { repoRoot: copy })).toBe(before);
	});
});
