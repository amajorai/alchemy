import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	LocalDriver,
	type LocalDriverOptions,
	wakeLoopbackFor,
} from "../src/provisioner/drivers/local";
import type {
	DriverContext,
	DriverServer,
} from "../src/provisioner/drivers/types";

const LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

async function hibernate(
	autoWake: boolean,
	resolveWakerServerId?: LocalDriverOptions["resolveWakerServerId"]
) {
	const repoRoot = await mkdtemp(join(tmpdir(), "local-driver-"));
	const lines: string[] = [];
	try {
		const driver = new LocalDriver({
			controlPlaneUrl: "http://localhost:3000",
			repoRoot,
			...(resolveWakerServerId ? { resolveWakerServerId } : {}),
		});
		const server = {
			_id: { toString: () => "507f1f77bcf86cd799439011" },
			autoWake: { enabled: autoWake },
			location: "fsn1",
			slug: "mc-test",
		} as unknown as DriverServer;
		const ctx: DriverContext = {
			action: "hibernate",
			agentToken: "token",
			log: (line) => lines.push(line),
			server,
			signal: new AbortController().signal,
			updateServer: () => Promise.resolve(),
			waitForAgent: () => Promise.resolve(true),
		};
		return { lines, result: await driver.run(ctx) };
	} finally {
		await rm(repoRoot, { force: true, recursive: true });
	}
}

describe("local driver wake-on-connect simulation", () => {
	test("wake loopback addresses are stable, distinct and never 127.0.0.1", () => {
		const a = wakeLoopbackFor("507f1f77bcf86cd799439011");
		const b = wakeLoopbackFor("507f1f77bcf86cd799439012");
		expect(a).toBe(wakeLoopbackFor("507f1f77bcf86cd799439011"));
		expect(a).not.toBe(b);
		for (const ip of [a, b]) {
			expect(ip).toMatch(LOOPBACK);
			expect(ip).not.toBe("127.0.0.1");
			const last = Number(ip.split(".")[3]);
			expect(last).toBeGreaterThanOrEqual(2);
			expect(last).toBeLessThanOrEqual(254);
		}
	});

	test("routes the loopback address to a registered waker", async () => {
		const locations: string[] = [];
		const { lines, result } = await hibernate(true, (location) => {
			locations.push(location);
			return Promise.resolve("4242");
		});
		expect(locations).toEqual(["fsn1"]);
		expect(result).toEqual({
			hostname: null,
			ipv4: wakeLoopbackFor("507f1f77bcf86cd799439011"),
			ipv6: null,
			wakerServerId: "4242",
		});
		expect(lines.join("\n")).toContain("waker 4242");
	});

	test("clears the address without a waker", async () => {
		const { result } = await hibernate(true, () => Promise.resolve(null));
		expect(result).toEqual({
			hostname: null,
			ipv4: null,
			ipv6: null,
			wakerServerId: null,
		});
	});

	test("never asks for a waker when auto-wake is off", async () => {
		let asked = false;
		const { result } = await hibernate(false, () => {
			asked = true;
			return Promise.resolve("4242");
		});
		expect(asked).toBe(false);
		expect(result.wakerServerId).toBeNull();
		expect(result.ipv4).toBeNull();
	});
});
