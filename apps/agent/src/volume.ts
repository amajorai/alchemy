import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isWithin } from "./paths";
import { exec, sleep } from "./util";

/** Where the Hetzner Volume is mounted on game VMs (same as service.ts). */
export const VOLUME_MOUNT_PATH = "/mnt/gamevol";
const VOLUME_WAIT_MS = 120_000;
const VOLUME_POLL_MS = 2000;

/** True when `path` is a mount point (different device than its parent). */
export async function isMountpoint(path: string): Promise<boolean> {
	try {
		const [self, parent] = await Promise.all([stat(path), stat(dirname(path))]);
		return self.dev !== parent.dev;
	} catch {
		return false;
	}
}

export interface WaitForVolumeOptions {
	isMounted?: (path: string) => Promise<boolean>;
	mountPath?: string;
	/** Try to mount it (fstab entry) while waiting. */
	nudge?: (path: string) => Promise<void>;
	pollMs?: number;
	timeoutMs?: number;
}

/**
 * The volume's fstab entry is `nofail`, so systemd does not order the agent
 * unit after the mount. When any of `paths` lives on the volume, wait for it
 * to be mounted instead of creating the data dir on the root disk (and
 * starting the game on an empty world there). Throws after the timeout so the
 * agent exits non-zero and systemd restarts it.
 */
export async function waitForVolume(
	paths: string[],
	options: WaitForVolumeOptions = {}
): Promise<void> {
	const mountPath = options.mountPath ?? VOLUME_MOUNT_PATH;
	if (!paths.some((path) => path !== mountPath && isWithin(path, mountPath))) {
		return;
	}
	const isMounted = options.isMounted ?? isMountpoint;
	const nudge =
		options.nudge ??
		(async (path: string) => {
			await exec(["mount", path], { timeoutMs: 30_000 }).catch(() => undefined);
		});
	const deadline = Date.now() + (options.timeoutMs ?? VOLUME_WAIT_MS);
	let nudged = false;
	while (!(await isMounted(mountPath))) {
		if (Date.now() >= deadline) {
			throw new Error(
				`${mountPath} is not mounted; refusing to start on the root disk`
			);
		}
		if (!nudged) {
			nudged = true;
			await nudge(mountPath);
			continue;
		}
		await sleep(options.pollMs ?? VOLUME_POLL_MS);
	}
}
