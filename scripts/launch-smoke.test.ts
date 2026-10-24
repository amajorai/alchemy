import { describe, expect, test } from "bun:test";

import {
	CONFIRM_FLAG,
	describePlan,
	parseAddress,
	parseSmokeArgs,
	readSmokeConfig,
	runPair,
	runSmoke,
	SMOKE_PAIRS,
	SmokeApi,
	type SmokeContext,
	selectPairs,
} from "./launch-smoke";

const ENV = {
	SMOKE_API_KEY: "agc_internal",
	SMOKE_API_URL: "https://api.example.com/",
};

interface Call {
	body: unknown;
	method: string;
	path: string;
}

/**
 * A fake platform API: create → running, hibernate → hibernated, wake →
 * running, delete. Every GET returns the current state.
 */
const fakeApi = (options: { failCreate?: boolean } = {}) => {
	const calls: Call[] = [];
	let status = "provisioning";
	let powerState = "stopped";
	const server = () => ({
		connectAddress: "mc.example.com:25565",
		id: "srv1",
		ipv4: "203.0.113.10",
		powerState,
		slug: "smoke-abc",
		status,
		statusMessage: null,
	});
	const fetchFn = (
		input: string,
		init?: { body?: string; headers?: Record<string, string>; method?: string }
	) => {
		const url = new URL(input);
		const method = init?.method ?? "GET";
		calls.push({
			body: init?.body ? JSON.parse(init.body) : undefined,
			method,
			path: url.pathname,
		});
		if (init?.headers?.Authorization !== "Bearer agc_internal") {
			return Promise.resolve(new Response("unauthorized", { status: 401 }));
		}
		if (method === "POST" && url.pathname === "/api/servers") {
			if (options.failCreate) {
				return Promise.resolve(
					Response.json({ code: "capacity_unavailable" }, { status: 409 })
				);
			}
			status = "active";
			powerState = "running";
			return Promise.resolve(
				Response.json({ checkoutUrl: null, server: server() })
			);
		}
		if (url.pathname.endsWith("/hibernate")) {
			status = "hibernated";
			powerState = "stopped";
		} else if (url.pathname.endsWith("/wake")) {
			status = "active";
			powerState = "running";
		}
		return Promise.resolve(Response.json(server()));
	};
	return { calls, fetchFn };
};

const context = (
	fetchFn: ReturnType<typeof fakeApi>["fetchFn"],
	probe: SmokeContext["probe"],
	lines: string[]
): SmokeContext => {
	const config = readSmokeConfig(ENV);
	return {
		api: new SmokeApi(config, fetchFn),
		args: parseSmokeArgs([CONFIRM_FLAG, "--timeout-minutes", "1"]),
		config,
		log: (line) => lines.push(line),
		pollMs: 1,
		probe,
	};
};

const pair = (label: string) => {
	const found = SMOKE_PAIRS.find((candidate) => candidate.label === label);
	if (!found) {
		throw new Error(`no pair ${label}`);
	}
	return found;
};

describe("launch-smoke guard rails", () => {
	test("refuses to create anything without the confirm flag", async () => {
		const { calls, fetchFn } = fakeApi();
		const lines: string[] = [];
		const code = await runSmoke({
			argv: [],
			env: ENV,
			fetch: fetchFn,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(2);
		expect(calls).toEqual([]);
		expect(lines.join("\n")).toContain(
			`Refusing to create real servers without ${CONFIRM_FLAG}`
		);
		expect(lines.join("\n")).toContain("list price while running");
	});

	test("needs an https API URL and an API key", () => {
		expect(() => readSmokeConfig({})).toThrow(
			"SMOKE_API_URL and SMOKE_API_KEY"
		);
		expect(() =>
			readSmokeConfig({ ...ENV, SMOKE_API_URL: "http://api.example.com" })
		).toThrow("https://");
		expect(() =>
			readSmokeConfig({ ...ENV, SMOKE_API_KEY: "session-cookie" })
		).toThrow("API key");
		expect(
			readSmokeConfig({ ...ENV, SMOKE_API_URL: "http://localhost:3001" }).apiUrl
		).toBe("http://localhost:3001");
		expect(readSmokeConfig(ENV).apiUrl).toBe("https://api.example.com");
	});

	test("arguments: launch locations only, known pair labels only", () => {
		expect(parseSmokeArgs(["--location", "hel1"]).location).toBe("hel1");
		expect(() => parseSmokeArgs(["--location", "ash"])).toThrow(
			"launch location"
		);
		expect(() => parseSmokeArgs(["--only", "doom-spark"])).toThrow(
			"pair labels"
		);
		expect(parseSmokeArgs(["--only", "tf2-ember"]).only).toEqual(["tf2-ember"]);
		expect(() => parseSmokeArgs(["--bogus"])).toThrow("Unknown argument");
	});

	test("one server per game; CS2 is skipped without a GSLT", () => {
		const games = new Set<string>(
			SMOKE_PAIRS.map((candidate) => candidate.gameId)
		);
		expect([...games].sort()).toEqual(
			["cs2", "minecraft-bedrock", "minecraft-java", "tf2"].sort()
		);
		expect(SMOKE_PAIRS.some((candidate) => !candidate.staticIp)).toBe(true);
		const without = selectPairs({ only: null }, { cs2Gslt: undefined });
		expect(without.pairs.map((candidate) => candidate.gameId)).not.toContain(
			"cs2"
		);
		expect(without.skipped[0]).toContain("SMOKE_CS2_GSLT");
		const withGslt = selectPairs({ only: null }, { cs2Gslt: "gslt" });
		expect(withGslt.pairs).toHaveLength(SMOKE_PAIRS.length);
		expect(describePlan(withGslt.pairs, "nbg1")).toContain("+ Static IP");
	});

	test("connect addresses: host:port, bracketed IPv6, bare host", () => {
		expect(parseAddress("mc.example.com:25566", 25_565)).toEqual({
			host: "mc.example.com",
			port: 25_566,
		});
		expect(parseAddress("[2001:db8::1]:27015", 1)).toEqual({
			host: "2001:db8::1",
			port: 27_015,
		});
		expect(parseAddress("2001:db8::1", 19_132)).toEqual({
			host: "2001:db8::1",
			port: 19_132,
		});
		expect(parseAddress(null, 1)).toBeNull();
	});
});

describe("launch-smoke flow (fake API)", () => {
	test("a static-IP server: create, probe, auto-wake, hibernate, waker answers, wake, delete", async () => {
		const { calls, fetchFn } = fakeApi();
		const lines: string[] = [];
		let sleeping = false;
		const probe: SmokeContext["probe"] = () =>
			Promise.resolve({ name: "Bedrock", sleeping });
		const ctx = context(fetchFn, probe, lines);
		const original = ctx.api.request.bind(ctx.api);
		ctx.api.request = (method, path, body) => {
			if (path.endsWith("/hibernate")) {
				sleeping = true;
			} else if (path.endsWith("/wake")) {
				sleeping = false;
			}
			return original(method, path, body);
		};
		const result = await runPair(ctx, pair("bedrock-spark"));
		expect(result.error).toBeNull();
		const mutations = calls
			.filter((call) => call.method !== "GET")
			.map((call) => `${call.method} ${call.path}`);
		expect(mutations).toEqual([
			"POST /api/servers",
			"PATCH /api/servers/srv1",
			"POST /api/servers/srv1/hibernate",
			"POST /api/servers/srv1/wake",
			"DELETE /api/servers/srv1",
		]);
		const create = calls[0]?.body as Record<string, unknown>;
		expect(create).toMatchObject({
			acceptEula: true,
			gameId: "minecraft-bedrock",
			location: "nbg1",
			planId: "spark",
			staticIp: true,
		});
		expect(Object.keys(result.timings).sort()).toEqual(
			["create", "firstProbe", "hibernate", "wake"].sort()
		);
	});

	test("a failed create is reported and nothing is left to delete", async () => {
		const { calls, fetchFn } = fakeApi({ failCreate: true });
		const lines: string[] = [];
		const ctx = context(
			fetchFn,
			() => Promise.resolve({ name: "x", sleeping: false }),
			lines
		);
		const result = await runPair(ctx, pair("tf2-ember"));
		expect(result.error).toContain("409");
		expect(calls.map((call) => call.method)).toEqual(["POST"]);
	});
});
