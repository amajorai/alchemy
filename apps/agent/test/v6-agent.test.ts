import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SNAT_CHAIN } from "@alchemy/shared/fleet";
import {
	type AgentEvent,
	type AgentHealthEvent,
	GAME_NETWORK_SUBNET,
	type GameRuntimeConfig,
	GameRuntimeConfigSchema,
	PrepareShutdownResultSchema,
} from "@alchemy/shared/protocol";
import type { AgentError } from "../src/errors";
import { FileManager } from "../src/fs";
import { GameManager } from "../src/game";
import {
	checkSnat,
	HealthReporter,
	hasSnatJump,
	hasSnatRule,
	parseEnvFile,
	readSnatIpv4,
} from "../src/health";
import { isBlockedAddress, isSelfAddress, vetUrl } from "../src/pull";
import { dispatchRpc, type RpcHandlers } from "../src/rpc";
import type {
	GameHandle,
	RuntimeDriver,
	RuntimeUsage,
} from "../src/runtime/types";
import { ZERO_USAGE } from "../src/runtime/types";
import {
	HostShutdown,
	type HostShutdownOptions,
	mountHolding,
	mountPointsBelow,
	parseMountInfo,
	UMOUNT_BUSY_RETRY_MS,
} from "../src/shutdown";
import type { ExecResult } from "../src/util";
import { tempDir } from "./helpers";

const ok = (stdout = ""): ExecResult => ({
	code: 0,
	stderr: "",
	stdout,
	timedOut: false,
});
const fail = (stderr: string, code = 1): ExecResult => ({
	code,
	stderr,
	stdout: "",
	timedOut: false,
});

// ---------------------------------------------------------------------------
// M1 prepareShutdown
// ---------------------------------------------------------------------------

const VOLUME = "/dev/disk/by-id/scsi-0HC_Volume_1";
const MOUNTINFO = [
	"22 1 252:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
	`98 22 8:16 / /mnt/gamevol rw,nosuid,nodev,relatime shared:50 - ext4 ${VOLUME} rw`,
	`99 98 8:16 /backups /mnt/gamevol/backups rw,nosuid,nodev,noexec,relatime shared:50 - ext4 ${VOLUME} rw`,
	"120 22 0:50 / /mnt/with\\040space rw - tmpfs tmpfs rw",
	"garbage line",
].join("\n");

describe("mount detection (v6 M1)", () => {
	test("parses mountinfo and finds the mount holding the data dir", () => {
		const entries = parseMountInfo(MOUNTINFO);
		expect(entries.map((e) => e.mountPoint)).toEqual([
			"/",
			"/mnt/gamevol",
			"/mnt/gamevol/backups",
			"/mnt/with space",
		]);
		expect(entries[1]).toEqual({
			fsType: "ext4",
			mountId: 98,
			mountPoint: "/mnt/gamevol",
			parentId: 22,
			source: VOLUME,
		});
		expect(mountHolding(entries, "/mnt/gamevol/data")?.mountPoint).toBe(
			"/mnt/gamevol"
		);
		expect(mountHolding(entries, "/mnt/gamevol/backups/x")?.mountPoint).toBe(
			"/mnt/gamevol/backups"
		);
		expect(mountHolding(entries, "/var/lib/data")?.mountPoint).toBe("/");
		expect(mountHolding(entries, "/mnt/gamevolume")?.mountPoint).toBe("/");
		expect(mountPointsBelow(entries, "/mnt/gamevol")).toEqual([
			"/mnt/gamevol/backups",
		]);
	});
});

interface Harness {
	calls: string[];
	shutdown: HostShutdown;
	sleeps: number[];
}

function harness(
	options: {
		dataDir?: string;
		mountinfo?: string;
		onMount?: () => ExecResult;
		onUmount?: (path: string, attempt: number) => ExecResult;
		stopGame?: () => Promise<boolean>;
	} & Partial<Pick<HostShutdownOptions, "drainTimeoutMs" | "runtime">> = {}
): Harness {
	const calls: string[] = [];
	const sleeps: number[] = [];
	const attempts = new Map<string, number>();
	let running = true;
	const shutdown = new HostShutdown({
		afterRemount: () => {
			calls.push("afterRemount");
			return Promise.resolve();
		},
		dataDir: options.dataDir ?? "/mnt/gamevol/data",
		drainTimeoutMs: options.drainTimeoutMs,
		readMountInfo: () => Promise.resolve(options.mountinfo ?? MOUNTINFO),
		resume: () => {
			calls.push("resume");
			return Promise.resolve();
		},
		run: (args) => {
			calls.push(args.join(" "));
			const [command, path = ""] = args;
			if (command === "umount") {
				const attempt = attempts.get(path) ?? 0;
				attempts.set(path, attempt + 1);
				return Promise.resolve(options.onUmount?.(path, attempt) ?? ok());
			}
			if (command === "mount") {
				return Promise.resolve(options.onMount?.() ?? ok());
			}
			return Promise.resolve(ok());
		},
		runtime: options.runtime ?? "docker",
		sleep: (ms) => {
			sleeps.push(ms);
			return Promise.resolve();
		},
		stopGame:
			options.stopGame ??
			(() => {
				calls.push("stopGame");
				const was = running;
				running = false;
				return Promise.resolve(was);
			}),
		suspend: () => {
			calls.push("suspend");
			return Promise.resolve();
		},
	});
	return { calls, shutdown, sleeps };
}

const stubHandlers = (calls: string[]): RpcHandlers =>
	({
		"fs.list": () => {
			calls.push("fs.list");
			return Promise.resolve({ entries: [], path: "" });
		},
		"power.start": () => {
			calls.push("power.start");
			return Promise.resolve({ ok: true });
		},
		"status.get": () =>
			Promise.resolve({ config: null, state: "stopped", stats: null }),
	}) as unknown as RpcHandlers;

describe("HostShutdown (v6 M1)", () => {
	test("stops, syncs and unmounts the volume (nested mounts first)", async () => {
		const { calls, shutdown } = harness();
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(PrepareShutdownResultSchema.parse(result)).toEqual(result);
		expect(result).toMatchObject({
			ok: true,
			stoppedGame: true,
			synced: true,
			unmounted: true,
		});
		expect(calls).toEqual([
			"suspend",
			"stopGame",
			"sync",
			"umount /mnt/gamevol/backups",
			"umount /mnt/gamevol",
		]);
		expect(calls.some((call) => call.includes("-l"))).toBe(false);
	});

	test("mutating RPCs answer busy while shutting down; cancel restores", async () => {
		const { calls, shutdown } = harness();
		const handlers = shutdown.guard(stubHandlers(calls));
		expect((await dispatchRpc(handlers, "power.start", {})).ok).toBe(true);
		await shutdown.prepare({ reason: "hibernate", unmount: true });
		expect(shutdown.active).toBe(true);
		const refused = await dispatchRpc(handlers, "power.start", {});
		expect(refused.ok === false && refused.error.code).toBe("busy");
		expect((await dispatchRpc(handlers, "fs.list", { path: "" })).ok).toBe(
			true
		);
		expect((await dispatchRpc(handlers, "status.get", {})).ok).toBe(true);

		calls.length = 0;
		expect(await shutdown.cancel()).toEqual({ ok: true, remounted: true });
		expect(calls).toEqual(["mount /mnt/gamevol", "afterRemount", "resume"]);
		expect(shutdown.active).toBe(false);
		expect((await dispatchRpc(handlers, "power.start", {})).ok).toBe(true);
		// A second cancel is a no-op.
		calls.length = 0;
		expect(await shutdown.cancel()).toEqual({ ok: true, remounted: false });
		expect(calls).toEqual([]);
	});

	test("a failed remount keeps the agent shutting down until a later cancel succeeds", async () => {
		let mountWorks = false;
		const { calls, shutdown } = harness({
			onMount: () =>
				mountWorks ? ok() : fail("mount: special device does not exist", 32),
		});
		const handlers = shutdown.guard(stubHandlers(calls));
		await shutdown.prepare({ reason: "hibernate", unmount: true });

		calls.length = 0;
		await expect(shutdown.cancel()).rejects.toThrow(
			"Could not remount /mnt/gamevol"
		);
		expect(calls).toEqual(["mount /mnt/gamevol"]);
		expect(shutdown.active).toBe(true);
		const refused = await dispatchRpc(handlers, "power.start", {});
		expect(refused.ok === false && refused.error.code).toBe("busy");

		mountWorks = true;
		calls.length = 0;
		expect(await shutdown.cancel()).toEqual({ ok: true, remounted: true });
		expect(calls).toEqual(["mount /mnt/gamevol", "afterRemount", "resume"]);
		expect(shutdown.active).toBe(false);
		expect((await dispatchRpc(handlers, "power.start", {})).ok).toBe(true);
	});

	test("is idempotent: finished steps are not redone", async () => {
		const { calls, shutdown } = harness();
		const [first, second] = await Promise.all([
			shutdown.prepare({ reason: "destroy", unmount: true }),
			shutdown.prepare({ reason: "destroy", unmount: true }),
		]);
		expect(first).toMatchObject({ stoppedGame: true, unmounted: true });
		// The game is already stopped, but the result keeps reporting the stop.
		expect(second).toMatchObject({ stoppedGame: true, unmounted: true });
		expect(calls.filter((call) => call === "suspend")).toHaveLength(1);
		expect(calls.filter((call) => call.startsWith("umount"))).toHaveLength(2);
	});

	test("unmount: false leaves the volume mounted (a later call may unmount)", async () => {
		const { calls, shutdown } = harness();
		const result = await shutdown.prepare({
			reason: "redeploy",
			unmount: false,
		});
		expect(result).toMatchObject({ stoppedGame: true, unmounted: false });
		expect(calls.some((call) => call.startsWith("umount"))).toBe(false);
		const later = await shutdown.prepare({ reason: "redeploy", unmount: true });
		expect(later.unmounted).toBe(true);
		calls.length = 0;
		expect(await shutdown.cancel()).toEqual({ ok: true, remounted: true });
	});

	test("the process runtime stops and syncs but never unmounts", async () => {
		const { calls, shutdown } = harness({ runtime: "process" });
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(result).toMatchObject({
			stoppedGame: true,
			synced: true,
			unmounted: false,
		});
		expect(calls).toEqual(["suspend", "stopGame", "sync"]);
	});

	test("a data dir on the root filesystem is not unmounted", async () => {
		const { calls, shutdown } = harness({ dataDir: "/srv/game/data" });
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(result.unmounted).toBe(false);
		expect(calls.some((call) => call.startsWith("umount"))).toBe(false);
	});

	test("retries a busy umount once after 2 s", async () => {
		const { calls, shutdown, sleeps } = harness({
			onUmount: (path, attempt) =>
				path === "/mnt/gamevol" && attempt === 0
					? fail("umount: /mnt/gamevol: target is busy.", 32)
					: ok(),
		});
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(result.unmounted).toBe(true);
		expect(sleeps).toEqual([UMOUNT_BUSY_RETRY_MS]);
		expect(calls.filter((call) => call === "umount /mnt/gamevol")).toHaveLength(
			2
		);
	});

	test("a volume that stays busy is reported, and cancel restores the nested mounts", async () => {
		const { calls, shutdown, sleeps } = harness({
			onUmount: (path) =>
				path === "/mnt/gamevol"
					? fail("umount: /mnt/gamevol: target is busy.", 32)
					: ok(),
		});
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(result.unmounted).toBe(false);
		expect(sleeps).toHaveLength(1);
		expect(calls.some((call) => call.includes("-l"))).toBe(false);
		calls.length = 0;
		expect(await shutdown.cancel()).toEqual({ ok: true, remounted: false });
		expect(calls).toEqual(["afterRemount", "resume"]);
	});

	test("a non-busy umount failure is not retried", async () => {
		const { shutdown, sleeps } = harness({
			onUmount: () => fail("umount: /mnt/gamevol/backups: not mounted.", 32),
		});
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(result.unmounted).toBe(false);
		expect(sleeps).toEqual([]);
	});

	test("waits for mutating RPCs that are already running", async () => {
		const calls: string[] = [];
		const { shutdown } = harness();
		let finish: () => void = () => undefined;
		const slow = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const handlers = shutdown.guard({
			"fs.writeText": async () => {
				await slow;
				calls.push("write done");
				return { ok: true };
			},
		} as unknown as RpcHandlers);
		const writing = dispatchRpc(handlers, "fs.writeText", {
			content: "x",
			path: "a.txt",
		});
		const preparing = shutdown
			.prepare({ reason: "destroy", unmount: false })
			.then((result) => {
				calls.push("prepared");
				return result;
			});
		// The drain holds the shutdown until the write finishes.
		finish();
		expect((await writing).ok).toBe(true);
		await preparing;
		expect(calls).toEqual(["write done", "prepared"]);
	});

	test("the drain wait is bounded", async () => {
		const { shutdown } = harness({ drainTimeoutMs: 5 });
		const handlers = shutdown.guard({
			"fs.writeText": () => new Promise(() => undefined),
		} as unknown as RpcHandlers);
		dispatchRpc(handlers, "fs.writeText", { content: "x", path: "a.txt" });
		const result = await shutdown.prepare({
			reason: "destroy",
			unmount: false,
		});
		expect(result.ok).toBe(true);
	});

	test("a failed graceful stop is reported, not thrown", async () => {
		const { shutdown } = harness({
			stopGame: () => Promise.reject(new Error("docker stop failed")),
		});
		const result = await shutdown.prepare({ reason: "destroy", unmount: true });
		expect(result).toMatchObject({
			ok: true,
			stoppedGame: false,
			synced: true,
		});
	});
});

/** A runtime whose game runs until it is stopped or crashed. */
class StubDriver implements RuntimeDriver {
	readonly kind = "process" as const;
	launches = 0;
	private exit: ((code: number | null) => void) | null = null;

	attach(): Promise<GameHandle | null> {
		return Promise.resolve(null);
	}

	exec(): Promise<never> {
		return Promise.reject(new Error("unsupported"));
	}

	install(): Promise<void> {
		return Promise.resolve();
	}

	launch(_config: GameRuntimeConfig, onLine: (line: string) => void) {
		this.launches += 1;
		const exited = new Promise<number | null>((resolve) => {
			this.exit = resolve;
		});
		queueMicrotask(() => onLine("Done"));
		const stop = () => {
			this.exit?.(0);
			return Promise.resolve();
		};
		return Promise.resolve<GameHandle>({
			exited,
			kill: stop,
			pid: null,
			terminate: stop,
			write: (line: string) => (line === "stop" ? stop() : Promise.resolve()),
		});
	}

	crash(): void {
		this.exit?.(137);
	}

	remove(): Promise<void> {
		return Promise.resolve();
	}

	usage(): Promise<RuntimeUsage> {
		return Promise.resolve(ZERO_USAGE);
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for the condition");
		}
		await Bun.sleep(5);
	}
}

describe("GameManager host shutdown (v6 M1)", () => {
	let dir = "";
	let cleanup: () => Promise<void> = async () => undefined;

	beforeEach(async () => {
		({ cleanup, dir } = await tempDir());
	});
	afterEach(async () => {
		await cleanup();
	});

	const config = GameRuntimeConfigSchema.parse({
		autoStart: true,
		cpuLimit: 1,
		dataMountPath: "/data",
		env: {},
		fileOwner: "1000:1000",
		gameId: "cs2",
		image: "cs2",
		memoryLimitMb: 1024,
		ports: [{ port: 27_015, protocol: "udp" }],
		query: "none",
		startedPattern: "Done",
		stopCommand: "stop",
	});

	test("stops like power.stop and refuses starts until resumed", async () => {
		const driver = new StubDriver();
		const events: AgentEvent[] = [];
		const game = new GameManager({
			dataDir: join(dir, "data"),
			driver,
			emit: (event) => events.push(event),
			stateDir: join(dir, "state"),
			timings: { crashRestartDelayMs: 1 },
		});
		await game.onWelcome(config);
		await waitFor(() => game.state === "running");

		expect(await game.prepareHostShutdown()).toBe(true);
		expect(game.state).toBe("stopped");
		expect(game.console.history(20).join("\n")).toContain("Stopping server...");
		// Persisted like power.stop: no autostart on the next agent start.
		const persisted = JSON.parse(
			await readFile(join(dir, "state", "state.json"), "utf8")
		) as { desiredRunning: boolean | null };
		expect(persisted.desiredRunning).toBe(false);

		// Idempotent: nothing left to stop.
		expect(await game.prepareHostShutdown()).toBe(false);
		await expect(game.start()).rejects.toMatchObject({ code: "busy" });
		// A (re)welcome does not autostart during the shutdown.
		await game.onWelcome({ ...config });
		expect(driver.launches).toBe(1);

		game.resumeAfterHostShutdown();
		await game.start();
		await waitFor(() => game.state === "running");
		expect(driver.launches).toBe(2);
		await game.stop();
	});

	test("a crash during the shutdown is not restarted", async () => {
		const driver = new StubDriver();
		const game = new GameManager({
			dataDir: join(dir, "data"),
			driver,
			emit: () => undefined,
			stateDir: join(dir, "state"),
			timings: { crashRestartDelayMs: 1, stopCommandTimeoutMs: 60_000 },
		});
		await game.onWelcome(config);
		await waitFor(() => game.state === "running");
		// Hold the power lock: the shutdown has started but not stopped the
		// game yet when it crashes.
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const locked = game.exclusive(() => held);
		const stopping = game.prepareHostShutdown();
		driver.crash();
		await waitFor(() => game.state !== "running");
		expect(game.state).toBe("stopped");
		expect(game.restartPending).toBe(false);
		release();
		await locked;
		// The game had already exited by the time the stop ran.
		expect(await stopping).toBe(false);
		expect(game.restartPending).toBe(false);
		expect(driver.launches).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// H1 SNAT status
// ---------------------------------------------------------------------------

const FLOATING = "203.0.113.10";
const SNAT_RULES = [
	`-N ${SNAT_CHAIN}`,
	`-A ${SNAT_CHAIN} -s ${GAME_NETWORK_SUBNET} ! -d ${GAME_NETWORK_SUBNET} -j SNAT --to-source ${FLOATING}`,
].join("\n");
const POSTROUTING = [
	"-P POSTROUTING ACCEPT",
	`-A POSTROUTING -j ${SNAT_CHAIN}`,
	"-A POSTROUTING -s 172.17.0.0/16 ! -o docker0 -j MASQUERADE",
	"-A POSTROUTING -s 172.30.0.0/16 ! -o alchemy0 -j MASQUERADE",
].join("\n");
const MASQUERADE_FIRST = [
	"-P POSTROUTING ACCEPT",
	"-A POSTROUTING -s 172.30.0.0/16 ! -o alchemy0 -j MASQUERADE",
	`-A POSTROUTING -j ${SNAT_CHAIN}`,
].join("\n");
const EGRESS_ENV = `# written by cloud-init\nALCHEMY_ALLOW_SMTP=0\nALCHEMY_SNAT_IPV4=${FLOATING}\n`;

function iptables(
	outputs: { chain?: ExecResult; postrouting?: ExecResult } = {}
): { calls: string[][]; run: (args: string[]) => Promise<ExecResult> } {
	const calls: string[][] = [];
	return {
		calls,
		run: (args) => {
			calls.push(args);
			const target = args.at(-1);
			if (target === SNAT_CHAIN) {
				return Promise.resolve(outputs.chain ?? ok(SNAT_RULES));
			}
			if (target === "POSTROUTING") {
				return Promise.resolve(outputs.postrouting ?? ok(POSTROUTING));
			}
			return Promise.resolve(fail("unexpected"));
		},
	};
}

describe("SNAT status (v6 H1)", () => {
	test("parses the egress env file", async () => {
		expect(
			parseEnvFile(
				`# c\nexport A=1\nB="two words"\nC='x'\n  D = 4 \nbad line\nE=\n`
			)
		).toEqual({ A: "1", B: "two words", C: "x", D: "4", E: "" });
		expect(await readSnatIpv4(() => Promise.resolve(EGRESS_ENV))).toBe(
			FLOATING
		);
		expect(await readSnatIpv4(() => Promise.resolve(null))).toBeNull();
		expect(
			await readSnatIpv4(() => Promise.resolve("ALCHEMY_SNAT_IPV4=nope\n"))
		).toBeNull();
	});

	test("parses iptables -S output", () => {
		expect(hasSnatRule(SNAT_RULES, FLOATING)).toBe(true);
		expect(hasSnatRule(SNAT_RULES, "203.0.113.11")).toBe(false);
		expect(hasSnatRule(`-N ${SNAT_CHAIN}`, FLOATING)).toBe(false);
		expect(hasSnatJump(POSTROUTING)).toBe(true);
		expect(
			hasSnatJump("-P POSTROUTING ACCEPT\n-A POSTROUTING -j MASQUERADE")
		).toBe(false);
		// Docker re-inserted its MASQUERADE at position 1, ahead of the jump.
		expect(hasSnatJump(MASQUERADE_FIRST)).toBe(false);
	});

	test("active when the chain SNATs to the Floating IP and POSTROUTING jumps to it", async () => {
		const fake = iptables();
		const status = await checkSnat({
			readEnv: () => Promise.resolve(EGRESS_ENV),
			root: true,
			run: fake.run,
			runtime: "docker",
		});
		expect(status).toBe("active");
		expect(fake.calls).toEqual([
			["iptables", "-w", "-t", "nat", "-S", SNAT_CHAIN],
			["iptables", "-w", "-t", "nat", "-S", "POSTROUTING"],
		]);
	});

	test("missing without the chain, with a stale address or without the jump", async () => {
		const base = {
			readEnv: () => Promise.resolve(EGRESS_ENV),
			root: true,
			runtime: "docker" as const,
		};
		expect(
			await checkSnat({
				...base,
				run: iptables({
					chain: fail("iptables: No chain/target/match by that name."),
				}).run,
			})
		).toBe("missing");
		expect(
			await checkSnat({
				...base,
				run: iptables({
					chain: ok(SNAT_RULES.replace(FLOATING, "198.51.100.7")),
				}).run,
			})
		).toBe("missing");
		expect(
			await checkSnat({
				...base,
				run: iptables({
					postrouting: ok(
						"-P POSTROUTING ACCEPT\n-A POSTROUTING -j MASQUERADE"
					),
				}).run,
			})
		).toBe("missing");
		expect(
			await checkSnat({
				...base,
				run: iptables({ postrouting: ok(MASQUERADE_FIRST) }).run,
			})
		).toBe("missing");
	});

	test("off without the env key; unknown when it cannot be checked", async () => {
		const fake = iptables();
		expect(
			await checkSnat({
				readEnv: () => Promise.resolve(null),
				root: true,
				run: fake.run,
				runtime: "docker",
			})
		).toBe("off");
		expect(
			await checkSnat({
				readEnv: () => Promise.resolve("ALCHEMY_ALLOW_SMTP=1\n"),
				root: true,
				run: fake.run,
				runtime: "docker",
			})
		).toBe("off");
		expect(fake.calls).toEqual([]);
		expect(
			await checkSnat({
				readEnv: () => Promise.resolve(EGRESS_ENV),
				root: true,
				run: fake.run,
				runtime: "process",
			})
		).toBe("unknown");
		expect(
			await checkSnat({
				readEnv: () => Promise.resolve(EGRESS_ENV),
				root: false,
				run: fake.run,
				runtime: "docker",
			})
		).toBe("unknown");
		expect(
			await checkSnat({
				readEnv: () => Promise.reject(new Error("EACCES")),
				root: true,
				run: fake.run,
				runtime: "docker",
			})
		).toBe("unknown");
		expect(
			await checkSnat({
				readEnv: () => Promise.resolve(EGRESS_ENV),
				root: true,
				run: () => Promise.reject(new Error("spawn iptables ENOENT")),
				runtime: "docker",
			})
		).toBe("unknown");
	});

	test("health events carry snat and are sent when it changes", async () => {
		const events: AgentHealthEvent[] = [];
		let snat: "active" | "missing" = "active";
		const health = new HealthReporter({
			egress: () => Promise.resolve("active"),
			emit: (event) => events.push(event),
			minIntervalMs: 0,
			sftp: () => null,
			snat: () => Promise.resolve(snat),
		});
		await health.checkNow();
		expect(health.snat).toBe("active");
		health.announce();
		expect(events).toEqual([
			{ egress: "active", event: "health", sftp: null, snat: "active" },
		]);
		await health.checkNow();
		health.changed();
		expect(events).toHaveLength(1);
		snat = "missing";
		await health.checkNow();
		health.changed();
		expect(events.at(-1)).toEqual({
			egress: "active",
			event: "health",
			sftp: null,
			snat: "missing",
		});
		health.stop();

		// Without a SNAT check the event keeps its pre-v6 shape.
		const legacy = new HealthReporter({
			egress: () => Promise.resolve("active"),
			emit: () => undefined,
			sftp: () => null,
		});
		await legacy.checkNow();
		expect(legacy.current()).toEqual({
			egress: "active",
			event: "health",
			sftp: null,
		});
	});
});

// ---------------------------------------------------------------------------
// L15 fs.pull DNS pinning + self blocklist
// ---------------------------------------------------------------------------

describe("fs.pull address guard (v6 L15)", () => {
	test("self addresses: exact IPv4, the IPv6 /64, mapped IPv4", () => {
		const self = ["95.217.1.1", "2a01:4f8:c0c:1234::1", null, FLOATING];
		expect(isSelfAddress("95.217.1.1", self)).toBe(true);
		expect(isSelfAddress("95.217.1.2", self)).toBe(false);
		expect(isSelfAddress(FLOATING, self)).toBe(true);
		expect(isSelfAddress("::ffff:95.217.1.1", self)).toBe(true);
		expect(isSelfAddress("2a01:4f8:c0c:1234::abcd", self)).toBe(true);
		expect(isSelfAddress("2a01:4f8:c0c:1235::1", self)).toBe(false);
		expect(isSelfAddress("95.217.1.1", [])).toBe(false);
	});

	test("refuses the VM's own addresses, the Floating IP and the game network", async () => {
		const guard = {
			blockedCidrs: [GAME_NETWORK_SUBNET],
			selfAddresses: () =>
				Promise.resolve(["95.217.1.1", "2a01:4f8:c0c:1234::1", FLOATING]),
		};
		const refused = async (url: string, addresses: string[]) => {
			const error = await vetUrl(url, {
				...guard,
				resolve: () => Promise.resolve(addresses),
			}).catch((e: unknown) => e);
			return (error as AgentError).code;
		};
		expect(await refused("https://me.example/x", ["95.217.1.1"])).toBe(
			"invalid_params"
		);
		expect(
			await refused("https://me.example/x", ["2a01:4f8:c0c:1234::99"])
		).toBe("invalid_params");
		expect(await refused("https://fip.example/x", [FLOATING])).toBe(
			"invalid_params"
		);
		expect(await refused(`http://${FLOATING}/x`, [])).toBe("invalid_params");
		// Any one bad address refuses the host.
		expect(
			await refused("https://mixed.example/x", ["1.1.1.1", "95.217.1.1"])
		).toBe("invalid_params");
		// The game network is refused even if the private check were relaxed.
		const game = await vetUrl("http://game.example/x", {
			...guard,
			isReserved: () => false,
			resolve: () => Promise.resolve(["172.30.0.5"]),
		}).catch((e: unknown) => e);
		expect((game as AgentError).code).toBe("invalid_params");
		const fine = await vetUrl("https://cdn.example/x", {
			...guard,
			resolve: () => Promise.resolve(["1.1.1.1"]),
		});
		expect(fine).toMatchObject({ address: "1.1.1.1", family: 4 });
		expect(fine.url.hostname).toBe("cdn.example");
	});

	describe("pinning against local servers", () => {
		const GOOD = "127.0.0.1";
		const EVIL = "127.0.0.2";
		let good: ReturnType<typeof Bun.serve> | null = null;
		let evil: ReturnType<typeof Bun.serve> | null = null;
		let evilHits = 0;
		let hosts: string[] = [];
		let dir = "";
		let cleanup: () => Promise<void> = async () => undefined;

		beforeEach(async () => {
			({ cleanup, dir } = await tempDir());
			evilHits = 0;
			hosts = [];
			good = Bun.serve({
				fetch: (request) => {
					hosts.push(request.headers.get("host") ?? "");
					const url = new URL(request.url);
					const location = url.searchParams.get("to");
					if (location) {
						return new Response(null, { headers: { location }, status: 302 });
					}
					return new Response("from the vetted address");
				},
				hostname: GOOD,
				port: 0,
			});
			evil = Bun.serve({
				fetch: () => {
					evilHits += 1;
					return new Response("from the rebound address");
				},
				hostname: EVIL,
				port: good.port,
			});
		});
		afterEach(async () => {
			good?.stop(true);
			evil?.stop(true);
			await cleanup();
		});

		/** A resolver answering `answers[host]` in turn (the last one repeats). */
		function rebinding(answers: Record<string, string[]>) {
			const lookups: string[] = [];
			return {
				lookups,
				resolve: (host: string) => {
					const queue = answers[host] ?? [];
					lookups.push(host);
					const answer = queue.length > 1 ? queue.shift() : queue[0];
					return answer
						? Promise.resolve([answer])
						: Promise.reject(new Error("ENOTFOUND"));
				},
			};
		}

		// Loopback stands in for the public internet; EVIL plays a private address.
		const isReserved = (ip: string) =>
			ip !== GOOD && (ip === EVIL || isBlockedAddress(ip));

		test("connects to the address that passed the check, not a second DNS answer", async () => {
			const resolver = rebinding({ "rebind.test": [GOOD, EVIL] });
			const files = new FileManager(dir, () => null, {
				pullGuard: { isReserved, resolve: resolver.resolve },
			});
			await files.pull("got.txt", `http://rebind.test:${good?.port}/file`);
			expect(await readFile(join(dir, "got.txt"), "utf8")).toBe(
				"from the vetted address"
			);
			expect(resolver.lookups).toEqual(["rebind.test"]);
			expect(evilHits).toBe(0);
			// The Host header keeps the name.
			expect(hosts).toEqual([`rebind.test:${good?.port}`]);
		});

		test("a host that resolves to a private address is refused", async () => {
			const resolver = rebinding({ "rebind.test": [EVIL, GOOD] });
			const files = new FileManager(dir, () => null, {
				pullGuard: { isReserved, resolve: resolver.resolve },
			});
			const error = await files
				.pull("got.txt", `http://rebind.test:${good?.port}/file`)
				.catch((e: unknown) => e);
			expect((error as AgentError).code).toBe("invalid_params");
			expect(evilHits).toBe(0);
		});

		test("redirects are re-vetted and re-pinned on every hop", async () => {
			const port = good?.port;
			const resolver = rebinding({
				"next.test": [GOOD, EVIL],
				"start.test": [GOOD, EVIL],
			});
			const files = new FileManager(dir, () => null, {
				pullGuard: { isReserved, resolve: resolver.resolve },
			});
			const hop = `http://next.test:${port}/final`;
			await files.pull(
				"hop.txt",
				`http://start.test:${port}/?to=${encodeURIComponent(hop)}`
			);
			expect(await readFile(join(dir, "hop.txt"), "utf8")).toBe(
				"from the vetted address"
			);
			expect(resolver.lookups).toEqual(["start.test", "next.test"]);
			expect(hosts).toEqual([`start.test:${port}`, `next.test:${port}`]);
			expect(evilHits).toBe(0);
		});

		test("redirects to private or metadata addresses are refused", async () => {
			const port = good?.port;
			const resolver = rebinding({
				"private.test": [EVIL],
				"start.test": [GOOD],
			});
			const files = new FileManager(dir, () => null, {
				pullGuard: { isReserved, resolve: resolver.resolve },
			});
			for (const target of [
				`http://private.test:${port}/x`,
				"http://169.254.169.254/hetzner/v1/metadata",
				`http://[::1]:${port}/x`,
			]) {
				const error = await files
					.pull(
						"x.txt",
						`http://start.test:${port}/?to=${encodeURIComponent(target)}`
					)
					.catch((e: unknown) => e);
				expect((error as AgentError).code).toBe("invalid_params");
			}
			expect(evilHits).toBe(0);
			expect(await Bun.file(join(dir, "x.txt")).exists()).toBe(false);
		});
	});
});
