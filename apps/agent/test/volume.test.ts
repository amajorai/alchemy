import { describe, expect, test } from "bun:test";
import type { ExecResult } from "../src/util";
import {
	findMount,
	growVolumeFilesystem,
	hardenFstab,
	hardenVolumeMounts,
	missingMountOptions,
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

describe("volume mount hardening (v3 H2)", () => {
	const VOLUME = "/mnt/gamevol";
	const BACKUPS = "/mnt/gamevol/backups";
	const FSTAB = [
		"# /etc/fstab",
		"UUID=root / ext4 defaults 0 1",
		"/dev/disk/by-id/scsi-0HC_Volume_1 /mnt/gamevol ext4 discard,nofail,defaults 0 0",
		"",
	].join("\n");

	test("missing options are computed per option", () => {
		expect(
			missingMountOptions("rw,nosuid,relatime", ["nosuid", "nodev"])
		).toEqual(["nodev"]);
		expect(missingMountOptions("rw,nodev,nosuid", ["nosuid", "nodev"])).toEqual(
			[]
		);
	});

	test("the fstab entry gains nosuid,nodev and nothing else changes", () => {
		const next = hardenFstab(FSTAB, VOLUME, ["nosuid", "nodev"]);
		expect(next).toBe(
			[
				"# /etc/fstab",
				"UUID=root / ext4 defaults 0 1",
				"/dev/disk/by-id/scsi-0HC_Volume_1 /mnt/gamevol ext4 discard,nofail,defaults,nosuid,nodev 0 0",
				"",
			].join("\n")
		);
		expect(hardenFstab(next ?? "", VOLUME, ["nosuid", "nodev"])).toBeNull();
		expect(
			hardenFstab("UUID=root / ext4 defaults 0 1\n", VOLUME, ["nodev"])
		).toBeNull();
	});

	function fakeHost(mounts: string) {
		const calls: string[][] = [];
		let fstab = FSTAB;
		const run = (cmd: string[]): Promise<ExecResult> => {
			calls.push(cmd);
			return Promise.resolve({
				code: 0,
				stderr: "",
				stdout: "",
				timedOut: false,
			});
		};
		return {
			calls,
			fstab: () => fstab,
			options: {
				backupDir: BACKUPS,
				mountPath: VOLUME,
				readFstab: () => Promise.resolve(fstab),
				readMounts: () => Promise.resolve(mounts),
				run,
				writeFstab: (text: string) => {
					fstab = text;
					return Promise.resolve();
				},
			},
		};
	}

	test("remounts the Volume, persists fstab and binds the backups dir noexec", async () => {
		const host = fakeHost(
			"/dev/sdb /mnt/gamevol ext4 rw,relatime,discard 0 0\n"
		);
		const outcome = await hardenVolumeMounts(host.options);
		expect(outcome.errors).toEqual([]);
		expect(host.calls).toEqual([
			["mount", "-o", "remount,nosuid,nodev", VOLUME],
			["mount", "--bind", BACKUPS, BACKUPS],
			["mount", "-o", "remount,bind,noexec,nosuid,nodev", BACKUPS],
		]);
		expect(host.fstab()).toContain("discard,nofail,defaults,nosuid,nodev");
	});

	test("is a no-op once everything is hardened", async () => {
		const host = fakeHost(
			[
				"/dev/sdb /mnt/gamevol ext4 rw,nosuid,nodev,relatime 0 0",
				"/dev/sdb /mnt/gamevol/backups ext4 rw,nosuid,nodev,noexec,relatime 0 0",
				"",
			].join("\n")
		);
		await host.options.writeFstab(
			hardenFstab(FSTAB, VOLUME, ["nosuid", "nodev"]) ?? FSTAB
		);
		const outcome = await hardenVolumeMounts(host.options);
		expect(outcome).toEqual({ actions: [], errors: [] });
		expect(host.calls).toEqual([]);
	});

	test("reports instead of throwing when the Volume is not mounted", async () => {
		const host = fakeHost("/dev/sda / ext4 rw 0 0\n");
		const outcome = await hardenVolumeMounts(host.options);
		expect(outcome.errors).toEqual(["/mnt/gamevol is not mounted"]);
		expect(host.calls).toEqual([]);
	});

	test("a failing remount is reported and the other steps still run", async () => {
		const host = fakeHost("/dev/sdb /mnt/gamevol ext4 rw 0 0\n");
		const outcome = await hardenVolumeMounts({
			...host.options,
			run: (cmd) =>
				Promise.resolve({
					code: cmd.includes("--bind") ? 0 : 32,
					stderr: "mount: permission denied",
					stdout: "",
					timedOut: false,
				}),
		});
		expect(outcome.errors).toHaveLength(2);
		expect(outcome.actions).toEqual(["fstab /mnt/gamevol"]);
	});
});
