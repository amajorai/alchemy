import { describe, expect, spyOn, test } from "bun:test";

import type { WakerAssignment } from "@alchemy/shared/waker";
import {
	WAKER_ASSIGNMENTS_PATH,
	WAKER_HEADERS,
	WAKER_TOKEN_STALE_HEADER,
	WAKER_WAKE_PATH,
} from "@alchemy/shared/waker";

import type { CommandResult } from "../src/addresses";
import {
	diffAddresses,
	parseLabeledAddresses,
	reconcileAddresses,
	wakerLabel,
} from "../src/addresses";
import {
	ControlClient,
	ControlError,
	STALE_TOKEN_WARNING,
} from "../src/control";
import { loadWakerConfigFromEnv } from "../src/main";
import { KeyedTokenBucket } from "../src/rate-limit";
import { AssignmentRegistry } from "../src/registry";
import { WAKER_VERSION } from "../src/version";

const assignment = (
	ip: string,
	overrides: Partial<WakerAssignment> = {}
): WakerAssignment => ({
	gameId: "minecraft-java",
	ip,
	maxPlayers: 20,
	name: "Test",
	ports: [{ port: 25_565, protocol: "tcp" }],
	serverId: `srv-${ip}`,
	state: "hibernated",
	...overrides,
});

describe("registry", () => {
	test("replace reports added / changed / removed and notifies listeners", () => {
		const registry = new AssignmentRegistry();
		const seen: string[] = [];
		registry.onChange((change) => {
			seen.push(
				`+${change.added.length} ~${change.changed.length} -${change.removed.length}`
			);
		});
		registry.replace([assignment("203.0.113.1"), assignment("203.0.113.2")]);
		registry.replace([assignment("203.0.113.1"), assignment("203.0.113.2")]);
		registry.replace([
			assignment("203.0.113.1", { state: "disabled" }),
			assignment("203.0.113.3"),
		]);
		expect(seen).toEqual(["+2 ~0 -0", "+1 ~1 -1"]);
		expect(registry.ips()).toEqual(["203.0.113.1", "203.0.113.3"]);
		expect(registry.byIp("203.0.113.1")?.state).toBe("disabled");
	});

	test("wake debounce per IP, never for non-hibernated, blocks and releases", () => {
		const registry = new AssignmentRegistry({ debounceMs: 1000 });
		registry.replace([
			assignment("203.0.113.1"),
			assignment("203.0.113.2", { state: "disabled" }),
			assignment("203.0.113.3", { state: "waking" }),
		]);
		expect(registry.claimWake("203.0.113.1", 0)).toBe(true);
		expect(registry.claimWake("203.0.113.1", 500)).toBe(false);
		expect(registry.claimWake("203.0.113.1", 1500)).toBe(true);
		registry.releaseWake("203.0.113.1");
		expect(registry.claimWake("203.0.113.1", 1600)).toBe(true);
		expect(registry.claimWake("203.0.113.2", 0)).toBe(false);
		expect(registry.claimWake("203.0.113.3", 0)).toBe(false);
		expect(registry.claimWake("198.51.100.1", 0)).toBe(false);

		registry.blockWakes("203.0.113.1", 10_000);
		expect(registry.claimWake("203.0.113.1", 9000)).toBe(false);
		expect(registry.claimWake("203.0.113.1", 10_001)).toBe(true);

		registry.markWaking("203.0.113.1");
		expect(registry.byIp("203.0.113.1")?.state).toBe("waking");
		expect(registry.claimWake("203.0.113.1", 50_000)).toBe(false);
	});

	test("duplicate IPs keep the first entry", () => {
		const registry = new AssignmentRegistry();
		registry.replace([
			assignment("203.0.113.1", { name: "first" }),
			assignment("203.0.113.1", { name: "second" }),
		]);
		expect(registry.byIp("203.0.113.1")?.name).toBe("first");
	});
});

describe("addresses", () => {
	const output = [
		"2: eth0    inet 203.0.113.5/32 scope global eth0:wk\\       valid_lft forever preferred_lft forever",
		"2: eth0    inet 203.0.113.6/32 scope global eth0:wk\\       valid_lft forever preferred_lft forever",
		"",
	].join("\n");

	test("parse and diff", () => {
		expect(parseLabeledAddresses(output)).toEqual([
			"203.0.113.5",
			"203.0.113.6",
		]);
		expect(parseLabeledAddresses("")).toEqual([]);
		expect(
			diffAddresses(
				["203.0.113.5", "203.0.113.6"],
				["203.0.113.6", "203.0.113.7", "nope"]
			)
		).toEqual({ add: ["203.0.113.7"], remove: ["203.0.113.5"] });
		expect(wakerLabel("eth0")).toBe("eth0:wk");
		expect(() => wakerLabel("averyverylongif0")).toThrow();
	});

	test("reconcile adds missing and removes stale labeled addresses", async () => {
		const calls: string[] = [];
		const ip = (args: string[]): Promise<CommandResult> => {
			calls.push(args.join(" "));
			if (args[3] === "show") {
				return Promise.resolve({ code: 0, stderr: "", stdout: output });
			}
			if (args.includes("203.0.113.8/32")) {
				return Promise.resolve({
					code: 2,
					stderr: "RTNETLINK answers: File exists",
					stdout: "",
				});
			}
			return Promise.resolve({ code: 0, stderr: "", stdout: "" });
		};
		const result = await reconcileAddresses(
			"eth0",
			["203.0.113.6", "203.0.113.7", "203.0.113.8"],
			ip
		);
		expect(result).toEqual({
			added: ["203.0.113.7", "203.0.113.8"],
			failed: [],
			removed: ["203.0.113.5"],
		});
		expect(calls).toEqual([
			"-4 -o addr show dev eth0 label eth0:wk",
			"addr add 203.0.113.7/32 dev eth0 label eth0:wk",
			"addr add 203.0.113.8/32 dev eth0 label eth0:wk",
			"addr del 203.0.113.5/32 dev eth0",
		]);
	});

	test("reconcile throws when the interface cannot be read", async () => {
		await expect(
			reconcileAddresses("eth9", [], () =>
				Promise.resolve({
					code: 1,
					stderr: "Device does not exist",
					stdout: "",
				})
			)
		).rejects.toThrow("eth9");
	});
});

describe("rate limit", () => {
	test("token bucket refills and bounds keys", () => {
		const bucket = new KeyedTokenBucket({
			capacity: 2,
			maxKeys: 2,
			refillPerSecond: 1,
		});
		expect(bucket.take("a", 0)).toBe(true);
		expect(bucket.take("a", 0)).toBe(true);
		expect(bucket.take("a", 0)).toBe(false);
		expect(bucket.take("a", 1000)).toBe(true);
		expect(bucket.take("b", 1000)).toBe(true);
		expect(bucket.take("c", 1000)).toBe(false);
		bucket.prune(100_000);
		expect(bucket.size).toBe(0);
		expect(bucket.take("c", 100_000)).toBe(true);
	});
});

describe("control client", () => {
	const token = "t".repeat(40);
	const okAssignments = {
		assignments: [assignment("203.0.113.1")],
		pollIntervalSeconds: 15,
	};

	test("sends auth + waker headers and validates responses", async () => {
		const requests: Request[] = [];
		const client = new ControlClient({
			baseUrl: "https://api.example.com/",
			fetch: ((input: string, init?: RequestInit) => {
				const request = new Request(input, init);
				requests.push(request);
				const body =
					new URL(request.url).pathname === WAKER_WAKE_PATH
						? { status: "queued" }
						: okAssignments;
				return Promise.resolve(Response.json(body));
			}) as typeof fetch,
			location: "fsn1",
			serverId: () => 4242,
			token,
		});
		expect(await client.assignments()).toEqual(okAssignments);
		expect(
			await client.wake({
				gameId: "minecraft-java",
				ip: "203.0.113.1",
				reason: "minecraft_login",
				username: "Steve",
			})
		).toEqual({ status: "queued" });
		const [get, post] = requests;
		expect(get?.url).toBe(`https://api.example.com${WAKER_ASSIGNMENTS_PATH}`);
		expect(get?.method).toBe("GET");
		expect(get?.headers.get("authorization")).toBe(`Bearer ${token}`);
		expect(get?.headers.get(WAKER_HEADERS.location)).toBe("fsn1");
		expect(get?.headers.get(WAKER_HEADERS.serverId)).toBe("4242");
		expect(get?.headers.get(WAKER_HEADERS.version)).toBe(WAKER_VERSION);
		expect(post?.method).toBe("POST");
		expect(await post?.json()).toEqual({
			gameId: "minecraft-java",
			ip: "203.0.113.1",
			reason: "minecraft_login",
			username: "Steve",
		});
	});

	test("warns once per process when the token is only accepted as the previous one (L3b)", async () => {
		const lines: string[] = [];
		const stderr = spyOn(process.stderr, "write").mockImplementation(
			(chunk: string | Uint8Array) => {
				lines.push(String(chunk));
				return true;
			}
		);
		try {
			const client = new ControlClient({
				baseUrl: "https://api.example.com",
				fetch: (() =>
					Promise.resolve(
						Response.json(okAssignments, {
							headers: { [WAKER_TOKEN_STALE_HEADER]: "1" },
						})
					)) as unknown as typeof fetch,
				location: "fsn1",
				serverId: () => 1,
				token,
			});
			expect(await client.assignments()).toEqual(okAssignments);
			expect(await client.assignments()).toEqual(okAssignments);
		} finally {
			stderr.mockRestore();
		}
		const warnings = lines.filter((line) => line.includes(STALE_TOKEN_WARNING));
		expect(warnings).toHaveLength(1);
		expect(STALE_TOKEN_WARNING).toBe(
			"control plane is rotating WAKER_TOKEN; redeploy the platform stack"
		);
	});

	test("retries 5xx, accepts a 429 rate_limited body, fails fast on 401", async () => {
		let calls = 0;
		const flaky = new ControlClient({
			attempts: 3,
			baseUrl: "https://api.example.com",
			fetch: (() => {
				calls += 1;
				return Promise.resolve(
					calls < 3
						? new Response("busy", { status: 503 })
						: Response.json(okAssignments)
				);
			}) as unknown as typeof fetch,
			location: "fsn1",
			serverId: () => null,
			token,
		});
		expect(await flaky.assignments()).toEqual(okAssignments);
		expect(calls).toBe(3);

		const limited = new ControlClient({
			baseUrl: "https://api.example.com",
			fetch: (() =>
				Promise.resolve(
					Response.json(
						{ retryAfterSeconds: 7, status: "rate_limited" },
						{ status: 429 }
					)
				)) as unknown as typeof fetch,
			location: "fsn1",
			serverId: () => 1,
			token,
		});
		expect(
			await limited.wake({
				gameId: "tf2",
				ip: "203.0.113.1",
				reason: "source_connect",
			})
		).toEqual({ retryAfterSeconds: 7, status: "rate_limited" });

		let unauthorizedCalls = 0;
		const unauthorized = new ControlClient({
			baseUrl: "https://api.example.com",
			fetch: (() => {
				unauthorizedCalls += 1;
				return Promise.resolve(new Response("no", { status: 401 }));
			}) as unknown as typeof fetch,
			location: "fsn1",
			serverId: () => 1,
			token,
		});
		const error = await unauthorized.assignments().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ControlError);
		expect((error as ControlError).status).toBe(401);
		expect(unauthorizedCalls).toBe(1);
	});
	test("drops assignments it cannot serve and keeps the rest", async () => {
		const client = new ControlClient({
			baseUrl: "https://api.example.com",
			fetch: (() =>
				Promise.resolve(
					Response.json({
						assignments: [
							assignment("203.0.113.1"),
							{ ...assignment("203.0.113.2"), gameId: "future-game" },
							null,
							assignment("203.0.113.3", { gameId: "tf2" }),
						],
						pollIntervalSeconds: 20,
					})
				)) as unknown as typeof fetch,
			location: "fsn1",
			serverId: () => 1,
			token,
		});
		const response = await client.assignments();
		expect(response.pollIntervalSeconds).toBe(20);
		expect(response.assignments.map((a) => a.ip)).toEqual([
			"203.0.113.1",
			"203.0.113.3",
		]);

		const broken = new ControlClient({
			attempts: 1,
			baseUrl: "https://api.example.com",
			fetch: (() =>
				Promise.resolve(
					Response.json({ assignments: [], pollIntervalSeconds: 1 })
				)) as unknown as typeof fetch,
			location: "fsn1",
			serverId: () => 1,
			token,
		});
		expect(await broken.assignments().catch((e: unknown) => e)).toBeInstanceOf(
			ControlError
		);
	});
});

describe("config", () => {
	const env = {
		WAKER_CONTROL_PLANE_URL: "https://api.example.com",
		WAKER_LOCATION: "nbg1",
		WAKER_TOKEN: "x".repeat(32),
	};

	test("defaults and overrides", () => {
		expect(loadWakerConfigFromEnv(env)).toEqual({
			controlPlaneUrl: "https://api.example.com",
			health: { hostname: "127.0.0.1", port: 9180 },
			hetznerServerId: null,
			iface: "eth0",
			location: "nbg1",
			logLevel: "info",
			token: "x".repeat(32),
		});
		expect(
			loadWakerConfigFromEnv({ ...env, WAKER_SERVER_ID: "123" }).hetznerServerId
		).toBe(123);
		expect(
			loadWakerConfigFromEnv({
				...env,
				WAKER_HEALTH_HOST: "0.0.0.0",
				WAKER_HEALTH_PORT: "8080",
			}).health
		).toEqual({ hostname: "0.0.0.0", port: 8080 });
		expect(
			loadWakerConfigFromEnv({ ...env, WAKER_HEALTH_PORT: "0" }).health
		).toBeNull();
	});

	test("rejects bad env", () => {
		expect(() =>
			loadWakerConfigFromEnv({ ...env, WAKER_HEALTH_PORT: "70000" })
		).toThrow("WAKER_HEALTH_PORT");
		expect(() =>
			loadWakerConfigFromEnv({ ...env, WAKER_HEALTH_PORT: "http" })
		).toThrow("WAKER_HEALTH_PORT");
		expect(() =>
			loadWakerConfigFromEnv({ ...env, WAKER_TOKEN: "short" })
		).toThrow("WAKER_TOKEN");
		expect(() =>
			loadWakerConfigFromEnv({ ...env, WAKER_LOCATION: "mars" })
		).toThrow("WAKER_LOCATION");
		expect(() =>
			loadWakerConfigFromEnv({ ...env, WAKER_SERVER_ID: "abc" })
		).toThrow("WAKER_SERVER_ID");
	});
});
