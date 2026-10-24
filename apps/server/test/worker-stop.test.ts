import { describe, expect, test } from "bun:test";

import { stopGameGracefully } from "../src/provisioner/worker";
import type { TunnelHub } from "../src/tunnel/hub";

type StopHub = Pick<TunnelHub, "call" | "isConnected">;

/** Fake agent RPC: records calls and replays a scripted sequence of states. */
function fakeHub(
	states: string[],
	{ connected = (): boolean => true }: { connected?: () => boolean } = {}
) {
	const calls: string[] = [];
	const hub = {
		call: (_serverId: string, method: string) => {
			calls.push(method);
			if (method === "power.stop") {
				return Promise.resolve({ ok: true });
			}
			const state = states.shift() ?? "running";
			return Promise.resolve({ state });
		},
		isConnected: () => connected(),
	} as unknown as StopHub;
	return { calls, hub };
}

const OPTS = { pollMs: 1, timeoutMs: 500 };

describe("stopGameGracefully", () => {
	test("sends power.stop then polls status.get until stopped", async () => {
		const { calls, hub } = fakeHub(["stopping", "stopping", "stopped"]);
		const stopped = await stopGameGracefully(
			hub,
			"s1",
			new AbortController().signal,
			OPTS
		);
		expect(stopped).toBe(true);
		expect(calls).toEqual([
			"power.stop",
			"status.get",
			"status.get",
			"status.get",
		]);
	});

	test("treats crashed as stopped", async () => {
		const { hub } = fakeHub(["crashed"]);
		expect(
			await stopGameGracefully(hub, "s1", new AbortController().signal, OPTS)
		).toBe(true);
	});

	test("gives up after the timeout", async () => {
		const { calls, hub } = fakeHub([]);
		const started = Date.now();
		const stopped = await stopGameGracefully(
			hub,
			"s1",
			new AbortController().signal,
			{ pollMs: 5, timeoutMs: 40 }
		);
		expect(stopped).toBe(false);
		expect(Date.now() - started).toBeGreaterThanOrEqual(35);
		expect(calls.filter((m) => m === "status.get").length).toBeGreaterThan(1);
	});

	test("stops polling when the agent goes offline", async () => {
		let polls = 0;
		const { calls, hub } = fakeHub([], {
			connected: () => {
				polls += 1;
				return polls < 3;
			},
		});
		const stopped = await stopGameGracefully(
			hub,
			"s1",
			new AbortController().signal,
			OPTS
		);
		expect(stopped).toBe(false);
		expect(calls).toEqual(["power.stop", "status.get", "status.get"]);
	});

	test("stops polling when aborted", async () => {
		const abort = new AbortController();
		abort.abort();
		const { calls, hub } = fakeHub([]);
		expect(await stopGameGracefully(hub, "s1", abort.signal, OPTS)).toBe(false);
		expect(calls).toEqual(["power.stop"]);
	});
});
