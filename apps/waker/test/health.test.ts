import { afterEach, describe, expect, test } from "bun:test";

import type { WakerAssignment } from "@alchemy/shared/waker";

import { FakeControl } from "../src/dev";
import { HEALTH_PATH, healthResponse, startHealthServer } from "../src/health";
import { HEALTHY_POLL_INTERVALS, Waker } from "../src/waker";

const assignment: WakerAssignment = {
	gameId: "minecraft-java",
	ip: "127.0.0.2",
	maxPlayers: 20,
	name: "Health",
	ports: [{ port: 25_565, protocol: "tcp" }],
	serverId: "srv-health",
	state: "hibernated",
};

const identity = () => ({ location: "fsn1", serverId: 1, version: "test" });

const started: Array<{ stop: () => Promise<void> | void }> = [];
afterEach(async () => {
	for (const item of started.splice(0)) {
		await item.stop();
	}
});

const newWaker = (control: FakeControl) => {
	const waker = new Waker({
		addresses: null,
		bindPort: () => 0,
		control,
		listenPorts: [{ port: 25_565, protocol: "tcp" }],
		pollIntervalSeconds: 5,
		tcpHostname: "127.0.0.1",
	});
	started.push({ stop: () => waker.stop() });
	return waker;
};

describe("waker health", () => {
	test("unhealthy before start, healthy after a successful poll", async () => {
		const waker = newWaker(new FakeControl([assignment], 5));
		const before = waker.health();
		expect(before.ok).toBe(false);
		expect(before.lastPollAt).toBeNull();
		expect(before.lastSuccessfulPollAgeSec).toBeNull();

		await waker.start();
		const after = waker.health();
		expect(after).toMatchObject({
			assignments: 1,
			lastPollOk: true,
			ok: true,
			pollIntervalSec: 5,
			running: true,
		});
		expect(after.lastPollAt).not.toBeNull();
	});

	test("turns unhealthy when polls keep failing past the grace window", async () => {
		const control = new FakeControl([assignment], 5);
		const waker = newWaker(control);
		await waker.start();
		control.assignments = () => Promise.reject(new Error("control plane down"));
		await waker.refresh();
		const graceMs = 5000 * HEALTHY_POLL_INTERVALS;
		// Still within the grace window: keeps serving the last list.
		expect(waker.health().ok).toBe(true);
		expect(waker.health().lastPollOk).toBe(false);
		expect(waker.health(Date.now() + graceMs + 1000).ok).toBe(false);
	});

	test("stopped wakers are unhealthy", async () => {
		const waker = newWaker(new FakeControl([assignment], 5));
		await waker.start();
		await waker.stop();
		expect(waker.health().ok).toBe(false);
	});
});

describe("GET /healthz", () => {
	const snapshot = (ok: boolean) => () => ({
		assignments: 2,
		lastPollAt: "2026-01-01T00:00:00.000Z",
		lastPollOk: ok,
		lastSuccessfulPollAgeSec: ok ? 3 : 900,
		ok,
		pollIntervalSec: 15,
		running: true,
	});

	test("200 when healthy, 503 when not, with identity", async () => {
		const healthy = healthResponse(
			new Request(`http://localhost${HEALTH_PATH}`),
			{ identity, snapshot: snapshot(true) }
		);
		expect(healthy.status).toBe(200);
		expect(healthy.headers.get("cache-control")).toBe("no-store");
		expect(await healthy.json()).toMatchObject({
			assignments: 2,
			location: "fsn1",
			ok: true,
			version: "test",
		});
		const sick = healthResponse(new Request(`http://localhost${HEALTH_PATH}`), {
			identity,
			snapshot: snapshot(false),
		});
		expect(sick.status).toBe(503);
	});

	test("unknown paths and methods", () => {
		const options = { identity, snapshot: snapshot(true) };
		expect(
			healthResponse(new Request("http://localhost/other"), options).status
		).toBe(404);
		expect(
			healthResponse(
				new Request(`http://localhost${HEALTH_PATH}`, { method: "POST" }),
				options
			).status
		).toBe(405);
	});

	test("serves over HTTP on loopback", async () => {
		const waker = newWaker(new FakeControl([assignment], 5));
		await waker.start();
		const server = startHealthServer({
			identity,
			port: 0,
			snapshot: () => waker.health(),
		});
		started.push({ stop: () => server.stop(true) });
		expect(server.hostname).toBe("127.0.0.1");
		const response = await fetch(
			`http://127.0.0.1:${server.port}${HEALTH_PATH}`
		);
		expect(response.status).toBe(200);
		expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
	});
});
