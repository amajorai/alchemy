import { describe, expect, test } from "bun:test";
import { waitForVolume } from "../src/volume";

describe("waitForVolume", () => {
	test("ignores paths that are not on the volume", async () => {
		let checked = false;
		await waitForVolume(["/tmp/data"], {
			isMounted: () => {
				checked = true;
				return Promise.resolve(false);
			},
		});
		expect(checked).toBe(false);
	});

	test("waits for the mount, nudging it once", async () => {
		let polls = 0;
		let nudges = 0;
		await waitForVolume(["/mnt/gamevol/data"], {
			isMounted: () => {
				polls += 1;
				return Promise.resolve(polls >= 3);
			},
			nudge: () => {
				nudges += 1;
				return Promise.resolve();
			},
			pollMs: 1,
		});
		expect(polls).toBe(3);
		expect(nudges).toBe(1);
	});

	test("refuses to start on the root disk after the timeout", async () => {
		await expect(
			waitForVolume(["/mnt/gamevol/data"], {
				isMounted: () => Promise.resolve(false),
				nudge: () => Promise.resolve(),
				pollMs: 1,
				timeoutMs: 20,
			})
		).rejects.toThrow("not mounted");
	});
});
