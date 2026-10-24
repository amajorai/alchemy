import { describe, expect, test } from "bun:test";
import { AgentError } from "../src/errors";
import { assertPublicUrl, isBlockedAddress } from "../src/pull";
import { dispatchRpc, type RpcHandlers } from "../src/rpc";
import { backoffDelay, EventBuffer } from "../src/tunnel";

const calls: unknown[] = [];
const handlers = new Proxy({} as RpcHandlers, {
	get: (_target, method: string) => (params: unknown) => {
		calls.push({ method, params });
		if (method === "fs.stat") {
			return Promise.reject(new AgentError("not_found", "nope"));
		}
		if (method === "power.kill") {
			return Promise.reject(new Error("boom"));
		}
		return Promise.resolve({ ok: true });
	},
});

describe("dispatchRpc", () => {
	test("unknown methods are unsupported", async () => {
		expect(await dispatchRpc(handlers, "fs.format", {})).toEqual({
			error: { code: "unsupported", message: "Unknown method: fs.format" },
			ok: false,
		});
		expect((await dispatchRpc(handlers, "__proto__", {})).ok).toBe(false);
	});

	test("invalid params are rejected before reaching the handler", async () => {
		calls.length = 0;
		const bad = [
			["fs.list", { path: 42 }],
			["fs.chmod", { mode: "999", path: "a" }],
			["console.command", { command: "" }],
			["fs.readChunk", { length: 10_000_000, offset: 0, path: "a" }],
			["backup.create", {}],
			["fs.delete", { paths: [] }],
			["fs.list", "not an object"],
		] as const;
		for (const [method, params] of bad) {
			const outcome = await dispatchRpc(handlers, method, params);
			expect(outcome.ok).toBe(false);
			if (!outcome.ok) {
				expect(outcome.error.code).toBe("invalid_params");
			}
		}
		expect(calls).toEqual([]);
	});

	test("valid params apply defaults; errors map to codes", async () => {
		calls.length = 0;
		expect(await dispatchRpc(handlers, "console.history", undefined)).toEqual({
			ok: true,
			result: { ok: true },
		});
		expect(calls).toEqual([
			{ method: "console.history", params: { lines: 500 } },
		]);
		expect(await dispatchRpc(handlers, "fs.stat", { path: "x" })).toEqual({
			error: { code: "not_found", message: "nope" },
			ok: false,
		});
		const crashed = await dispatchRpc(handlers, "power.kill", {});
		expect(crashed.ok === false && crashed.error.code).toBe("internal");
	});
});

describe("network guard", () => {
	test("blocks private, loopback, link-local, metadata and ULA addresses", () => {
		for (const ip of [
			"127.0.0.1",
			"10.1.2.3",
			"172.16.0.1",
			"192.168.1.1",
			"169.254.169.254",
			"100.64.0.1",
			"0.0.0.0",
			"::1",
			"::",
			"fe80::1",
			"fd00::1",
			"fc12:3456::1",
			"::ffff:127.0.0.1",
			"::ffff:169.254.169.254",
			"ff02::1",
		]) {
			expect(isBlockedAddress(ip)).toBe(true);
		}
		for (const ip of [
			"1.1.1.1",
			"95.217.1.1",
			"2a01:4f8::1",
			"2606:4700::1111",
		]) {
			expect(isBlockedAddress(ip)).toBe(false);
		}
	});

	test("rejects non-http and local URLs", async () => {
		for (const url of [
			"file:///etc/passwd",
			"ftp://example.com/a",
			"http://localhost/a",
			"http://127.0.0.1:8080/",
			"http://[::1]/",
			"http://169.254.169.254/hetzner/v1/metadata",
			"http://user:pw@1.1.1.1/",
		]) {
			const error = await assertPublicUrl(url).catch((e: unknown) => e);
			expect((error as AgentError).code).toBe("invalid_params");
		}
		expect((await assertPublicUrl("https://1.1.1.1/x")).hostname).toBe(
			"1.1.1.1"
		);
	});
});

describe("tunnel helpers", () => {
	test("backoff is jittered and capped", () => {
		expect(backoffDelay(0, () => 0)).toBe(500);
		expect(backoffDelay(0, () => 1)).toBe(1000);
		expect(backoffDelay(10, () => 1)).toBe(30_000);
		expect(backoffDelay(100, () => 0)).toBe(15_000);
	});

	test("event buffer drops console oldest-first and keeps latest stats", () => {
		const buffer = new EventBuffer(3);
		const ev = (payload: Parameters<EventBuffer["push"]>[0]["payload"]) =>
			buffer.push({ payload, ts: 0, type: "event" });
		ev({ event: "state", state: "starting" });
		ev({ event: "console", lines: ["1"] });
		ev({ event: "console", lines: ["2"] });
		ev({ event: "console", lines: ["3"] });
		ev({ event: "state", state: "running" });
		const drained = buffer.drain().map((f) => f.payload);
		expect(drained).toEqual([
			{ event: "state", state: "starting" },
			{ event: "console", lines: ["3"] },
			{ event: "state", state: "running" },
		]);
	});
});
