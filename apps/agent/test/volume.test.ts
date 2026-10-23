import { describe, expect, test } from "bun:test";
import type { ExecResult } from "../src/util";
import {
	findMount,
	growVolumeFilesystem,
	parseDumpe2fsSize,
	parseMountTable,
	waitForVolume,
} from "../src/volume";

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

const MOUNTS = `sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0
/dev/sda1 / ext4 rw,relatime,discard,errors=remount-ro 0 0
/dev/sdb /mnt/gamevol ext4 rw,relatime,discard 0 0
/dev/sdc /mnt/with\\040space xfs rw 0 0
`;

const DUMPE2FS = `dumpe2fs 1.47.0 (5-Feb-2023)
Filesystem volume name:   <none>
Block count:              5242880
Reserved block count:     262144
Block size:               4096
`;

function result(stdout: string, code = 0): ExecResult {
	return { code, stderr: code === 0 ? "" : "boom", stdout, timedOut: false };
}

describe("volume filesystem growth", () => {
	test("parses the mount table (octal escapes, last mount wins)", () => {
		const entries = parseMountTable(
			`${MOUNTS}/dev/sdd /mnt/gamevol ext4 rw 0 0\n`
		);
		expect(findMount(entries, "/mnt/with space")).toMatchObject({
			device: "/dev/sdc",
			fsType: "xfs",
		});
		expect(findMount(entries, "/mnt/gamevol")?.device).toBe("/dev/sdd");
		expect(findMount(parseMountTable(MOUNTS), "/mnt/gamevol")?.device).toBe(
			"/dev/sdb"
		);
		expect(findMount(entries, "/nope")).toBeNull();
		expect(parseDumpe2fsSize(DUMPE2FS)).toBe(5_242_880 * 4096);
		expect(parseDumpe2fsSize("nothing")).toBeNull();
	});

	test("runs resize2fs only when the device grew", async () => {
		const calls: string[][] = [];
		const fsBytes = 5_242_880 * 4096;
		let deviceBytes = fsBytes;
		const run = (args: string[]) => {
			calls.push(args);
			if (args[0] === "blockdev") {
				return Promise.resolve(result(`${deviceBytes}\n`));
			}
			if (args[0] === "dumpe2fs") {
				return Promise.resolve(result(DUMPE2FS));
			}
			return Promise.resolve(result("resized"));
		};
		const options = { readMounts: () => Promise.resolve(MOUNTS), run };
		expect(await growVolumeFilesystem(options)).toMatchObject({ grown: false });
		expect(calls.some((c) => c[0] === "resize2fs")).toBe(false);

		deviceBytes = 2 * fsBytes;
		expect(await growVolumeFilesystem(options)).toEqual({
			fromBytes: fsBytes,
			grown: true,
			toBytes: deviceBytes,
		});
		expect(calls.at(-1)).toEqual(["resize2fs", "/dev/sdb"]);
	});

	test("never throws: unmounted, other filesystems, tool failures", async () => {
		const failing = () => Promise.resolve(result("", 1));
		expect(
			await growVolumeFilesystem({
				readMounts: () => Promise.resolve("/dev/sda1 / ext4 rw 0 0\n"),
				run: failing,
			})
		).toMatchObject({ grown: false, reason: "/mnt/gamevol is not mounted" });
		expect(
			await growVolumeFilesystem({
				mountPath: "/mnt/with space",
				readMounts: () => Promise.resolve(MOUNTS),
				run: failing,
			})
		).toMatchObject({ grown: false, reason: "unsupported filesystem xfs" });
		expect(
			await growVolumeFilesystem({
				readMounts: () => Promise.resolve(MOUNTS),
				run: failing,
			})
		).toMatchObject({ grown: false });
		expect(
			await growVolumeFilesystem({
				readMounts: () => Promise.reject(new Error("no procfs")),
				run: failing,
			})
		).toEqual({ grown: false, reason: "no procfs" });
	});
});
