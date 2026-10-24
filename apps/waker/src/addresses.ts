/**
 * Keep the Floating IPs assigned to this waker configured on its network
 * interface. Hetzner routes a Floating IP to the server it is assigned to,
 * but the kernel only accepts traffic for addresses it owns, so each one is
 * added as `<ip>/32` with the label `<iface>:wk`. Only labeled addresses are
 * ever removed, so the primary address and anything an operator added stay
 * untouched. Addresses are not persisted (no netplan): after a reboot the
 * first poll adds them again.
 */
import { isIPv4 } from "node:net";

import { createLogger } from "./log";

const log = createLogger("addresses");

/** Linux limits interface labels to IFNAMSIZ - 1 = 15 characters. */
const MAX_LABEL_LENGTH = 15;
const LABEL_SUFFIX = ":wk";
const INET_HOST = /\binet (\d{1,3}(?:\.\d{1,3}){3})\/32\b/g;
const ALREADY_EXISTS = /File exists/i;
const NOT_PRESENT = /Cannot assign requested address|No such|not found/i;

export interface CommandResult {
	code: number;
	stderr: string;
	stdout: string;
}

/** Runs `ip <args>`; injectable for tests. */
export type IpCommand = (args: string[]) => Promise<CommandResult>;

export const runIp: IpCommand = async (args) => {
	const proc = Bun.spawn(["ip", ...args], {
		stderr: "pipe",
		stdin: "ignore",
		stdout: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stderr, stdout };
};

export function wakerLabel(iface: string): string {
	const label = `${iface}${LABEL_SUFFIX}`;
	if (label.length > MAX_LABEL_LENGTH) {
		throw new Error(
			`Interface name "${iface}" is too long for an address label (max ${MAX_LABEL_LENGTH - LABEL_SUFFIX.length} characters)`
		);
	}
	return label;
}

/** IPv4 /32 addresses in `ip -4 -o addr show … label <label>` output. */
export function parseLabeledAddresses(output: string): string[] {
	const found = new Set<string>();
	for (const [, ip] of output.matchAll(INET_HOST)) {
		if (ip && isIPv4(ip)) {
			found.add(ip);
		}
	}
	return [...found].sort();
}

export function diffAddresses(
	current: readonly string[],
	desired: readonly string[]
): { add: string[]; remove: string[] } {
	const have = new Set(current);
	const want = new Set(desired.filter((ip) => isIPv4(ip)));
	return {
		add: [...want].filter((ip) => !have.has(ip)).sort(),
		remove: [...have].filter((ip) => !want.has(ip)).sort(),
	};
}

export interface ReconcileResult {
	added: string[];
	failed: string[];
	removed: string[];
}

/** Make the labeled /32 addresses on `iface` exactly `ips`. */
export async function reconcileAddresses(
	iface: string,
	ips: readonly string[],
	ip: IpCommand = runIp
): Promise<ReconcileResult> {
	const label = wakerLabel(iface);
	const shown = await ip([
		"-4",
		"-o",
		"addr",
		"show",
		"dev",
		iface,
		"label",
		label,
	]);
	if (shown.code !== 0) {
		throw new Error(
			`ip addr show dev ${iface} failed (${shown.code}): ${shown.stderr.trim()}`
		);
	}
	const { add, remove } = diffAddresses(
		parseLabeledAddresses(shown.stdout),
		ips
	);
	const result: ReconcileResult = { added: [], failed: [], removed: [] };
	for (const address of add) {
		const out = await ip([
			"addr",
			"add",
			`${address}/32`,
			"dev",
			iface,
			"label",
			label,
		]);
		if (out.code === 0 || ALREADY_EXISTS.test(out.stderr)) {
			result.added.push(address);
		} else {
			result.failed.push(address);
			log.warn(`could not add ${address}/32 to ${iface}`, out.stderr.trim());
		}
	}
	for (const address of remove) {
		const out = await ip(["addr", "del", `${address}/32`, "dev", iface]);
		if (out.code === 0 || NOT_PRESENT.test(out.stderr)) {
			result.removed.push(address);
		} else {
			result.failed.push(address);
			log.warn(
				`could not remove ${address}/32 from ${iface}`,
				out.stderr.trim()
			);
		}
	}
	if (result.added.length > 0 || result.removed.length > 0) {
		log.info("interface addresses updated", {
			added: result.added,
			iface,
			removed: result.removed,
		});
	}
	return result;
}
