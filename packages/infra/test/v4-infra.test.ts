import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	PERSISTENT_STATE_DIR,
	PERSISTENT_STATE_FILES,
	syncPersistentState,
} from "@alchemy/agent/service";
import { DNS_RECORD_TTL_SECONDS } from "@alchemy/shared/domains";
import { GAMES } from "@alchemy/shared/games";
import { formatExtraPortsEnv } from "@alchemy/shared/ports";
import { SFTP_HOST_KEY_FILE, SFTP_PORT } from "@alchemy/shared/sftp";
import { resolveSync, spawnSync } from "bun";

import {
	buildBunBundle,
	NATIVE_ADDON_STUB_MESSAGE,
	nativeAddonStubPlugin,
} from "../src/bun-bundle";
import { buildGameServerCommand } from "../src/commands";
import type { ResolvedZone } from "../src/dns";
import {
	gameDnsRecords,
	ipv6HostAddress,
	platformHostname,
	readGameNetwork,
} from "../src/game-network";
import {
	agentUnitEnv,
	gameFirewallRules,
	gameServerPlan,
	readGameServerInputs,
} from "../src/game-server";
import {
	collectApiEnv,
	collectWebEnv,
	platformWarnings,
	readPlatformInputs,
} from "../src/platform";

const repoRoot = resolve(import.meta.dir, "../../..");
const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const javaEnv = {
	GS_AGENT_TOKEN: "a".repeat(40),
	GS_CONTROL_PLANE_URL: "https://api.example.com",
	GS_DNS_ZONE: "play.example.com",
	GS_GAME_ID: "minecraft-java",
	GS_LOCATION: "fsn1",
	GS_PLAN_ID: "ember",
	GS_RUNNING: "true",
	GS_SERVER_ID: "65f0c0ffee0123456789abcd",
	GS_SLUG: "mc-abc123",
} as const;

const zone: ResolvedZone = { name: "example.com", prefix: "play", zoneId: 7 };
const ruleKeys = (rules: ReturnType<typeof gameFirewallRules>) =>
	rules.map((rule) => `${rule.protocol}/${rule.port ?? "-"}`);

describe("firewall: extra ports and SFTP (v4 F13/F9)", () => {
	test("extra ports and 2022/tcp are opened from anywhere, once", () => {
		const network = readGameNetwork({
			GS_EXTRA_PORTS: formatExtraPortsEnv([
				{ port: 19_132, protocol: "udp" },
				{ port: 8100, protocol: "tcp" },
				{ port: 24_454, protocol: "udp" },
			]),
			GS_SFTP_ENABLED: "1",
		});
		const rules = gameFirewallRules(
			GAMES["minecraft-java"],
			["198.51.100.1/32"],
			network
		);
		const keys = ruleKeys(rules);
		for (const key of [
			"tcp/25565",
			"tcp/8100",
			"udp/19132",
			"udp/24454",
			`tcp/${SFTP_PORT}`,
			"icmp/-",
			"tcp/22",
		]) {
			expect(keys).toContain(key);
		}
		expect(new Set(keys).size).toBe(keys.length);
		const sftp = rules.find((rule) => rule.port === String(SFTP_PORT));
		expect(sftp?.sourceIps).toEqual(["0.0.0.0/0", "::/0"]);
		// SSH keeps its restricted sources.
		expect(rules.find((rule) => rule.port === "22")?.sourceIps).toEqual([
			"198.51.100.1/32",
		]);
	});

	test("an extra port equal to a game port is not duplicated", () => {
		const rules = gameFirewallRules(GAMES.cs2, ["0.0.0.0/0"], {
			extraPorts: [{ port: 27_015, protocol: "udp" }],
			sftpEnabled: false,
		});
		expect(ruleKeys(rules).filter((key) => key === "udp/27015")).toHaveLength(
			1
		);
	});

	test("without the knobs the rules are exactly the v3 rules", () => {
		const v3 = gameFirewallRules(GAMES["minecraft-java"], ["0.0.0.0/0"]);
		const inputs = readGameServerInputs({ ...javaEnv, GS_EXTRA_PORTS: "" });
		expect(gameServerPlan(inputs).firewall?.rules).toEqual(
			gameFirewallRules(GAMES["minecraft-java"], inputs.options.sshAllowedCidrs)
		);
		expect(ruleKeys(v3)).not.toContain(`tcp/${SFTP_PORT}`);
		expect(
			readGameServerInputs({ ...javaEnv, GS_SFTP_ENABLED: "0" }).network
		).toEqual({ extraPorts: [], sftpEnabled: false });
	});

	test("malformed GS_EXTRA_PORTS fails the deploy readably", () => {
		expect(() =>
			readGameServerInputs({ ...javaEnv, GS_EXTRA_PORTS: "19132/sctp" })
		).toThrow("GS_EXTRA_PORTS");
		expect(() => readGameNetwork({ GS_EXTRA_PORTS: "0/tcp" })).toThrow(
			"Invalid GS_EXTRA_PORTS"
		);
	});
});

describe("network-only redeploys (v4)", () => {
	const networkVariants = [
		{},
		{ GS_EXTRA_PORTS: "8100/tcp,19132/udp" },
		{ GS_SFTP_ENABLED: "1" },
		{ GS_HOSTNAME_LABEL: "castle" },
		{
			GS_EXTRA_PORTS: "24454/udp",
			GS_HOSTNAME_LABEL: "castle",
			GS_SFTP_ENABLED: "1",
		},
	] as const;

	const planFor = (overrides: Record<string, string>) =>
		gameServerPlan(readGameServerInputs({ ...javaEnv, ...overrides }));

	test("the VM, its agent unit, the Volume and the Floating IP never change", () => {
		for (const running of ["true", "false"] as const) {
			const base = planFor({ GS_RUNNING: running });
			for (const variant of networkVariants) {
				const next = planFor({ ...variant, GS_RUNNING: running });
				expect(next.vm).toEqual(base.vm);
				expect(next.agentEnv).toEqual(base.agentEnv);
				expect(next.volume).toEqual(base.volume);
				expect(next.floatingIp).toEqual(base.floatingIp);
				expect(next.ipAssignment).toEqual(base.ipAssignment);
				expect(next.firewall?.labels).toEqual(base.firewall?.labels);
			}
		}
	});

	test("hibernated + new GS_EXTRA_PORTS: only the Firewall rules differ", () => {
		const hibernated = {
			GS_RUNNING: "false",
			GS_WAKER_SERVER_ID: "4242",
		};
		const before = planFor(hibernated);
		const after = planFor({ ...hibernated, GS_EXTRA_PORTS: "19132/udp" });
		expect(before.vm).toBeNull();
		expect(after.vm).toBeNull();
		expect(after.agentEnv).toBeNull();
		expect(after.ipAssignment).toEqual({ kind: "waker", serverId: 4242 });
		const changed = (Object.keys(before) as (keyof typeof before)[]).filter(
			(key) => JSON.stringify(before[key]) !== JSON.stringify(after[key])
		);
		expect(changed).toEqual(["firewall"]);
		expect(ruleKeys(after.firewall?.rules ?? [])).toContain("udp/19132");
		// DNS records do not depend on the extra ports at all.
		const dns = (env: Record<string, string>) => {
			const inputs = readGameServerInputs({ ...javaEnv, ...env });
			return gameDnsRecords({
				domain: "play.example.com",
				game: inputs.game,
				label: inputs.env.GS_HOSTNAME_LABEL,
				running: false,
				slug: inputs.env.GS_SLUG,
				zone,
			});
		};
		expect(dns({ ...hibernated, GS_EXTRA_PORTS: "19132/udp" })).toEqual(
			dns(hibernated)
		);
	});

	test("a plan change still reaches the VM (the comparison is meaningful)", () => {
		expect(planFor({ GS_PLAN_ID: "blaze" }).vm).not.toEqual(planFor({}).vm);
		expect(planFor({ GS_ALLOW_SMTP: "1" }).vm).not.toEqual(planFor({}).vm);
	});

	test("the program declares the planned props and one RecordSet per planned record", () => {
		const source = readFileSync(
			join(import.meta.dir, "../src/game-server.ts"),
			"utf8"
		);
		expect(source).toContain('Firewall("Firewall", stagePlan.firewall)');
		expect(source).toContain('FloatingIp("Ip", stagePlan.floatingIp)');
		expect(source).toContain("yield* RecordSet(record.id, {");
		expect(source).toContain("serverType: vm.serverType");
		expect(source).toContain("env: agentUnitEnv(env)");
	});

	test("the agent unit env keeps the v3 values", () => {
		const env = agentUnitEnv(readGameServerInputs(javaEnv).env);
		expect(env.AGENT_STATE_DIR).toBe("/var/lib/alchemy-agent");
		expect(env.AGENT_REQUIRE_IMAGE_DIGEST).toBe("true");
		expect(env.AGENT_DATA_DIR).toBe("/mnt/gamevol/data");
		expect(Object.keys(env).some((key) => key.startsWith("GS_"))).toBe(false);
	});

	test("the provisioner command forwards the v4 knobs", () => {
		const { env } = buildGameServerCommand("deploy", {
			env: {
				...javaEnv,
				GS_EXTRA_PORTS: "8100/tcp",
				GS_HOSTNAME_LABEL: "castle",
				GS_SFTP_ENABLED: "1",
			},
			hcloudToken: "tok",
			repoRoot,
			stage: "gs-mc-abc123",
		});
		expect(env.GS_EXTRA_PORTS).toBe("8100/tcp");
		expect(env.GS_HOSTNAME_LABEL).toBe("castle");
		expect(env.GS_SFTP_ENABLED).toBe("1");
	});
});

describe("DNS records (v4 F5)", () => {
	const java = GAMES["minecraft-java"];
	const records = (
		overrides: Partial<Parameters<typeof gameDnsRecords>[0]> = {}
	) =>
		gameDnsRecords({
			domain: "play.example.com",
			game: java,
			label: undefined,
			running: true,
			slug: "mc-abc123",
			zone,
			...overrides,
		});

	test("slug only: the v3 A record plus the Minecraft SRV record", () => {
		expect(records()).toEqual([
			{
				id: "Dns",
				name: "mc-abc123.play",
				ttl: DNS_RECORD_TTL_SECONDS,
				type: "A",
				value: { kind: "ipv4" },
			},
			{
				id: "Srv",
				name: "_minecraft._tcp.mc-abc123.play",
				ttl: DNS_RECORD_TTL_SECONDS,
				type: "SRV",
				value: {
					kind: "literal",
					value: "0 5 25565 mc-abc123.play.example.com.",
				},
			},
		]);
	});

	test("games without SRV get only the A record", () => {
		for (const game of [GAMES.cs2, GAMES.tf2, GAMES["minecraft-bedrock"]]) {
			expect(records({ game }).map((record) => record.id)).toEqual(["Dns"]);
			expect(
				records({ game, label: "castle" }).map((record) => record.id)
			).toEqual(["Dns", "VanityDns", "VanityDnsV6"]);
		}
	});

	test("a vanity label adds A, SRV and (while running) AAAA", () => {
		const running = records({ label: "castle" });
		expect(
			running.map((record) => [record.id, record.type, record.name])
		).toEqual([
			["Dns", "A", "mc-abc123.play"],
			["Srv", "SRV", "_minecraft._tcp.mc-abc123.play"],
			["VanityDns", "A", "castle.play"],
			["VanitySrv", "SRV", "_minecraft._tcp.castle.play"],
			["VanityDnsV6", "AAAA", "castle.play"],
		]);
		expect(running.find((record) => record.id === "VanitySrv")?.value).toEqual({
			kind: "literal",
			value: "0 5 25565 castle.play.example.com.",
		});
		const hibernated = records({ label: "castle", running: false });
		expect(hibernated.map((record) => record.id)).toEqual([
			"Dns",
			"Srv",
			"VanityDns",
			"VanitySrv",
		]);
		// Removing the label removes exactly its records.
		expect(records({ running: false })).toEqual(
			hibernated.filter((record) => !record.id.startsWith("Vanity"))
		);
	});

	test("apex zones, a label equal to the slug, unique ids", () => {
		const apex = records({
			domain: "example.com",
			label: "castle",
			zone: { name: "example.com", prefix: "", zoneId: 1 },
		});
		expect(apex.find((record) => record.id === "VanityDns")?.name).toBe(
			"castle"
		);
		expect(records({ label: "mc-abc123" }).map((record) => record.id)).toEqual([
			"Dns",
			"Srv",
			"VanityDnsV6",
		]);
		const ids = apex.map((record) => record.id);
		expect(new Set(ids).size).toBe(ids.length);
		const keys = apex.map((record) => `${record.name}/${record.type}`);
		expect(new Set(keys).size).toBe(keys.length);
	});

	test("IPv6 host address and the connect hostname", () => {
		expect(ipv6HostAddress("2a01:4f8:c17:1234::/64")).toBe(
			"2a01:4f8:c17:1234::1"
		);
		expect(ipv6HostAddress("2a01:4f8::5")).toBe("2a01:4f8::5");
		expect(() => ipv6HostAddress("203.0.113.1/32")).toThrow("IPv6");
		expect(platformHostname("play.example.com", "mc-abc123", undefined)).toBe(
			"mc-abc123.play.example.com"
		);
		expect(platformHostname("play.example.com", "mc-abc123", "castle")).toBe(
			"castle.play.example.com"
		);
		const source = readFileSync(
			join(import.meta.dir, "../src/game-server.ts"),
			"utf8"
		);
		expect(source).toContain("platformHostname(dnsDomain, slug, label)");
	});

	test("an invalid or reserved label is refused by the contract", () => {
		expect(() =>
			readGameServerInputs({ ...javaEnv, GS_HOSTNAME_LABEL: "admin" })
		).toThrow("GS_HOSTNAME_LABEL");
		expect(() =>
			readGameServerInputs({ ...javaEnv, GS_HOSTNAME_LABEL: "a_b" })
		).toThrow("GS_HOSTNAME_LABEL");
	});
});

describe("agent bundle: native addons (v4 F9)", () => {
	test("a required .node addon becomes a throwing stub; one output file", async () => {
		const dir = tempDir("alchemy-native-");
		writeFileSync(join(dir, "addon.node"), "not really an addon");
		writeFileSync(
			join(dir, "entry.ts"),
			[
				"let loaded = 'native';",
				"try { require('./addon.node'); } catch (error) { loaded = String(error.message); }",
				"try { require('./missing/build/Release/other.node'); } catch {}",
				"console.log(loaded);",
				"",
			].join("\n")
		);
		const out = await buildBunBundle({
			entry: join(dir, "entry.ts"),
			fileName: "agent.js",
			label: "native-test",
			tempPrefix: "alchemy-native-out-",
		});
		expect(readdirSync(out)).toEqual(["agent.js"]);
		const bundle = readFileSync(join(out, "agent.js"), "utf8");
		expect(bundle).toContain(NATIVE_ADDON_STUB_MESSAGE);
		// Only the base name is embedded, never the checkout path.
		expect(bundle).toContain(`${NATIVE_ADDON_STUB_MESSAGE}: other.node`);
		const run = spawnSync(["bun", join(out, "agent.js")], { stdout: "pipe" });
		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString().trim()).toBe(
			`${NATIVE_ADDON_STUB_MESSAGE}: addon.node`
		);
	});

	test("ssh2 bundles into a single file and runs on pure-JS crypto", async () => {
		const agentDir = join(repoRoot, "apps/agent");
		const ssh2Main = resolveSync("ssh2", agentDir);
		const cryptoModule = join(ssh2Main, "../protocol/crypto.js");
		const dir = tempDir("alchemy-ssh2-");
		writeFileSync(
			join(dir, "entry.ts"),
			[
				`import ssh2 from ${JSON.stringify(ssh2Main)};`,
				`import { bindingAvailable } from ${JSON.stringify(cryptoModule)};`,
				"const keys = ssh2.utils.generateKeyPairSync('ed25519');",
				"console.log(JSON.stringify({ bindingAvailable, server: typeof ssh2.Server, key: keys.private.split('\\n')[0] }));",
				"",
			].join("\n")
		);
		const out = await buildBunBundle({
			entry: join(dir, "entry.ts"),
			fileName: "agent.js",
			label: "ssh2-test",
			tempPrefix: "alchemy-ssh2-out-",
		});
		expect(readdirSync(out)).toEqual(["agent.js"]);
		const run = spawnSync(["bun", join(out, "agent.js")], {
			cwd: tempDir("alchemy-ssh2-run-"),
			stdout: "pipe",
		});
		expect(run.exitCode).toBe(0);
		expect(JSON.parse(run.stdout.toString())).toEqual({
			bindingAvailable: false,
			key: "-----BEGIN OPENSSH PRIVATE KEY-----",
			server: "function",
		});
	}, 30_000);

	test("other emitted assets fail the build instead of shipping silently", async () => {
		const dir = tempDir("alchemy-asset-");
		writeFileSync(join(dir, "blob.bin"), "x");
		writeFileSync(
			join(dir, "entry.ts"),
			'import blob from "./blob.bin" with { type: "file" };\nconsole.log(blob);\n'
		);
		await expect(
			buildBunBundle({
				entry: join(dir, "entry.ts"),
				fileName: "agent.js",
				label: "asset-test",
				tempPrefix: "alchemy-asset-out-",
			})
		).rejects.toThrow("must be a single file");
		expect(nativeAddonStubPlugin.name).toBe("alchemy-native-addon-stub");
	});
});

describe("agent launcher: persistent state on the Volume (v4 F9)", () => {
	const setup = () => {
		const root = tempDir("alchemy-persist-");
		const mountPath = join(root, "mnt");
		const stateDir = join(root, "state");
		const persistDir = join(mountPath, ".alchemy-agent");
		mkdirSync(mountPath);
		let mounted = true;
		const sync = () =>
			syncPersistentState({
				isMounted: () => mounted,
				mountPath,
				persistDir,
				stateDir,
			});
		return {
			persistDir,
			setMounted: (value: boolean) => {
				mounted = value;
			},
			stateDir,
			sync,
		};
	};
	const [keyFile] = PERSISTENT_STATE_FILES;

	test("mirrors the SFTP host key file of the shared contract", () => {
		expect(keyFile).toBe(SFTP_HOST_KEY_FILE);
		expect(PERSISTENT_STATE_DIR).toBe("/mnt/gamevol/.alchemy-agent");
	});

	test("a new key is saved; the Volume copy wins afterwards", () => {
		const { persistDir, stateDir, sync } = setup();
		expect(sync()).toEqual({ installed: [], saved: [] });
		expect(statSync(persistDir).mode % 0o1000).toBe(0o700);

		writeFileSync(join(stateDir, keyFile), "key-1");
		expect(sync()).toEqual({ installed: [], saved: [keyFile] });
		expect(readFileSync(join(persistDir, keyFile), "utf8")).toBe("key-1");
		expect(statSync(join(persistDir, keyFile)).mode % 0o1000).toBe(0o600);
		expect(sync()).toEqual({ installed: [], saved: [] });

		// A replacement VM (empty state dir) gets the persisted key back.
		const fresh = join(stateDir, "..", "state-2");
		expect(
			syncPersistentState({
				isMounted: () => true,
				mountPath: join(persistDir, ".."),
				persistDir,
				stateDir: fresh,
			})
		).toEqual({ installed: [keyFile], saved: [] });
		expect(readFileSync(join(fresh, keyFile), "utf8")).toBe("key-1");
		expect(statSync(join(fresh, keyFile)).mode % 0o1000).toBe(0o600);

		// A differing local key never overwrites the persisted identity.
		writeFileSync(join(stateDir, keyFile), "key-2");
		expect(sync()).toEqual({ installed: [keyFile], saved: [] });
		expect(readFileSync(join(stateDir, keyFile), "utf8")).toBe("key-1");
		expect(readFileSync(join(persistDir, keyFile), "utf8")).toBe("key-1");
	});

	test("nothing happens before the Volume is mounted or when state lives on it", () => {
		const { persistDir, setMounted, stateDir, sync } = setup();
		setMounted(false);
		expect(sync().skipped).toBe("not_mounted");
		expect(existsSync(persistDir)).toBe(false);
		expect(
			syncPersistentState({
				isMounted: () => true,
				mountPath: join(persistDir, ".."),
				persistDir,
				stateDir: join(persistDir, "..", "agent-state"),
			}).skipped
		).toBe("state_on_volume");
		expect(existsSync(stateDir)).toBe(false);
	});

	test("symlinks are never followed", () => {
		const { persistDir, stateDir, sync } = setup();
		sync();
		const outside = join(stateDir, "..", "outside");
		writeFileSync(outside, "secret");
		chmodSync(outside, 0o644);
		symlinkSync(outside, join(stateDir, keyFile));
		// A symlinked local file is not saved to the Volume.
		expect(sync()).toEqual({ installed: [], saved: [] });
		expect(existsSync(join(persistDir, keyFile))).toBe(false);
		// With a persisted key, the symlink itself is replaced (not its target).
		writeFileSync(join(persistDir, keyFile), "key-1");
		expect(sync()).toEqual({ installed: [keyFile], saved: [] });
		expect(lstatSync(join(stateDir, keyFile)).isSymbolicLink()).toBe(false);
		expect(readFileSync(outside, "utf8")).toBe("secret");
	});
});

describe("platform env (v4)", () => {
	const platformEnv = {
		BETTER_AUTH_SECRET: "s".repeat(32),
		DATABASE_URL: "mongodb://localhost/test",
		HCLOUD_TOKEN: "h",
		PLATFORM_DOMAIN: "example.com",
		PLATFORM_REPO_URL: "https://github.com/example/repo.git",
	};
	const hosts = { apiHost: "api.example.com", appHost: "app.example.com" };
	const s3 = {
		BACKUP_S3_ACCESS_KEY_ID: "AKIA",
		BACKUP_S3_BUCKET: "game-backups",
		BACKUP_S3_ENDPOINT: "https://fsn1.your-objectstorage.com",
		BACKUP_S3_REGION: "fsn1",
		BACKUP_S3_SECRET_ACCESS_KEY: "secret",
	};

	test("optional services and operator knobs reach the API when set", () => {
		const optionalEnv = {
			...s3,
			ADMIN_EMAILS: "ops@example.com",
			ADMIN_TOKEN: "t".repeat(40),
			CF_API_KEY: "cf",
			NEXT_PUBLIC_TURNSTILE_SITE_KEY: "site",
			PROVISIONER_GLOBAL_CONCURRENCY: "4",
			TRIAL_ENABLED: "0",
			TURNSTILE_SECRET_KEY: "turnstile",
		};
		const apiEnv = collectApiEnv({ ...platformEnv, ...optionalEnv }, hosts);
		for (const [key, value] of Object.entries(optionalEnv)) {
			expect(apiEnv[key]).toBe(value);
		}
	});

	test("unset optional services stay absent", () => {
		const apiEnv = collectApiEnv(platformEnv, hosts);
		for (const key of [
			"BACKUP_S3_BUCKET",
			"CF_API_KEY",
			"TURNSTILE_SECRET_KEY",
			"ADMIN_EMAILS",
			"TRIAL_ENABLED",
		]) {
			expect(apiEnv[key]).toBeUndefined();
		}
		// Platform backup credentials are still not forwarded.
		expect(
			collectApiEnv(
				{ ...platformEnv, PLATFORM_BACKUP_S3_SECRET_ACCESS_KEY: "x" },
				hosts
			).PLATFORM_BACKUP_S3_SECRET_ACCESS_KEY
		).toBeUndefined();
	});

	test("the API gets the Turnstile site key under the name the server reads", () => {
		const apiEnv = collectApiEnv(
			{
				...platformEnv,
				NEXT_PUBLIC_TURNSTILE_SITE_KEY: " site ",
				TURNSTILE_SECRET_KEY: "turnstile",
			},
			hosts
		);
		expect(apiEnv.TURNSTILE_SITE_KEY).toBe("site");
		expect(apiEnv.TURNSTILE_SECRET_KEY).toBe("turnstile");
		// An explicit TURNSTILE_SITE_KEY (or override) wins over the web's key.
		expect(
			collectApiEnv(
				{
					...platformEnv,
					NEXT_PUBLIC_TURNSTILE_SITE_KEY: "web",
					TURNSTILE_SITE_KEY: "api",
				},
				hosts
			).TURNSTILE_SITE_KEY
		).toBe("api");
		expect(
			collectApiEnv(
				{
					...platformEnv,
					NEXT_PUBLIC_TURNSTILE_SITE_KEY: "web",
					PLATFORM_API_ENV_TURNSTILE_SITE_KEY: "override",
				},
				hosts
			).TURNSTILE_SITE_KEY
		).toBe("override");
		expect(
			collectApiEnv(platformEnv, hosts).TURNSTILE_SITE_KEY
		).toBeUndefined();
		// The server's config reads exactly this variable.
		const serverConfig = readFileSync(
			join(repoRoot, "apps/server/src/config.ts"),
			"utf8"
		);
		expect(serverConfig).toContain("env.TURNSTILE_SITE_KEY");
	});

	test("a Turnstile secret without a site key warns at plan time", () => {
		const warns = (env: NodeJS.ProcessEnv) =>
			platformWarnings(env, null).some((w) => w.includes("TURNSTILE"));
		expect(warns({ ...platformEnv, TURNSTILE_SECRET_KEY: "s" })).toBe(true);
		expect(
			warns({
				...platformEnv,
				NEXT_PUBLIC_TURNSTILE_SITE_KEY: "k",
				TURNSTILE_SECRET_KEY: "s",
			})
		).toBe(false);
		expect(warns(platformEnv)).toBe(false);
	});

	test("a partial BACKUP_S3_* set fails at plan time", () => {
		const { BACKUP_S3_SECRET_ACCESS_KEY: _, ...partial } = s3;
		expect(() => collectApiEnv({ ...platformEnv, ...partial }, hosts)).toThrow(
			"BACKUP_S3_SECRET_ACCESS_KEY"
		);
		expect(() =>
			collectApiEnv(
				{ ...platformEnv, ...s3, BACKUP_S3_BUCKET: "Bad_Bucket" },
				hosts
			)
		).toThrow("BACKUP_S3_BUCKET");
	});

	test("the web env only gains the Turnstile site key when it is set", () => {
		expect(collectWebEnv(platformEnv, hosts)).toEqual({
			NEXT_PUBLIC_SERVER_URL: "https://api.example.com",
			NODE_ENV: "production",
		});
		expect(
			readPlatformInputs({
				...platformEnv,
				NEXT_PUBLIC_TURNSTILE_SITE_KEY: "site",
			}).webEnv
		).toEqual({
			NEXT_PUBLIC_SERVER_URL: "https://api.example.com",
			NEXT_PUBLIC_TURNSTILE_SITE_KEY: "site",
			NODE_ENV: "production",
		});
		const source = readFileSync(
			join(import.meta.dir, "../src/platform.ts"),
			"utf8"
		);
		expect(source).toContain("env: inputs.webEnv,");
	});
});
