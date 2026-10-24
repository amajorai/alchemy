import { readdir, readFile } from "node:fs/promises";

const CLOCK_TICKS = 100;
const PAGE_SIZE = 4096;

interface ProcStat {
	cpuTicks: number;
	pid: number;
	ppid: number;
	rssBytes: number;
}

const STAT_PATTERN = /^\d+ \(.*\) (.*)$/s;
const WHITESPACE = /\s+/;
const NUMERIC = /^\d+$/;
const MEM_TOTAL = /MemTotal:\s+(\d+) kB/;

async function readProcStat(pid: number): Promise<ProcStat | null> {
	try {
		const raw = await readFile(`/proc/${pid}/stat`, "utf8");
		const match = STAT_PATTERN.exec(raw.trim());
		if (!match?.[1]) {
			return null;
		}
		// Fields after "(comm)": state(0) ppid(1) ... utime(11) stime(12) ... rss(21)
		const fields = match[1].split(" ");
		return {
			cpuTicks: Number(fields[11]) + Number(fields[12]),
			pid,
			ppid: Number(fields[1]),
			rssBytes: Number(fields[21]) * PAGE_SIZE,
		};
	} catch {
		return null;
	}
}

/** Sum CPU ticks and RSS of a process and all its descendants. */
async function treeUsage(
	rootPid: number
): Promise<{ cpuTicks: number; rssBytes: number } | null> {
	let pids: number[];
	try {
		pids = (await readdir("/proc")).filter((n) => NUMERIC.test(n)).map(Number);
	} catch {
		return null;
	}
	const stats = (await Promise.all(pids.map(readProcStat))).filter(
		(s): s is ProcStat => s !== null
	);
	const children = new Map<number, ProcStat[]>();
	let root: ProcStat | undefined;
	for (const s of stats) {
		if (s.pid === rootPid) {
			root = s;
		}
		const list = children.get(s.ppid) ?? [];
		list.push(s);
		children.set(s.ppid, list);
	}
	if (!root) {
		return null;
	}
	let cpuTicks = 0;
	let rssBytes = 0;
	const queue = [root];
	const seen = new Set<number>();
	while (queue.length > 0) {
		const current = queue.pop() as ProcStat;
		if (seen.has(current.pid)) {
			continue;
		}
		seen.add(current.pid);
		cpuTicks += current.cpuTicks;
		rssBytes += current.rssBytes;
		queue.push(...(children.get(current.pid) ?? []));
	}
	return { cpuTicks, rssBytes };
}

/** Tracks CPU percentage of a process tree between samples. */
export class ProcessSampler {
	private last: { at: number; pid: number; ticks: number } | null = null;

	async sample(
		pid: number
	): Promise<{ cpuPercent: number; memoryBytes: number }> {
		const usage = await treeUsage(pid);
		if (!usage) {
			return { cpuPercent: 0, memoryBytes: 0 };
		}
		const now = performance.now();
		let cpuPercent = 0;
		if (this.last && this.last.pid === pid) {
			const seconds = (now - this.last.at) / 1000;
			if (seconds > 0) {
				cpuPercent =
					((usage.cpuTicks - this.last.ticks) / CLOCK_TICKS / seconds) * 100;
			}
		}
		this.last = { at: now, pid, ticks: usage.cpuTicks };
		return {
			cpuPercent: Math.max(0, Math.round(cpuPercent * 10) / 10),
			memoryBytes: usage.rssBytes,
		};
	}
}

/** Total host memory in bytes from /proc/meminfo (0 if unavailable). */
export async function hostMemoryBytes(): Promise<number> {
	try {
		const raw = await readFile("/proc/meminfo", "utf8");
		const match = MEM_TOTAL.exec(raw);
		return match?.[1] ? Number(match[1]) * 1024 : 0;
	} catch {
		return 0;
	}
}

/** Cumulative host network counters (all non-loopback interfaces). */
export async function hostNetBytes(): Promise<{ rx: number; tx: number }> {
	try {
		const raw = await readFile("/proc/net/dev", "utf8");
		let rx = 0;
		let tx = 0;
		for (const line of raw.split("\n").slice(2)) {
			const [iface, data] = line.split(":");
			if (!(iface && data) || iface.trim() === "lo") {
				continue;
			}
			const fields = data.trim().split(WHITESPACE).map(Number);
			rx += fields[0] ?? 0;
			tx += fields[8] ?? 0;
		}
		return { rx, tx };
	} catch {
		return { rx: 0, tx: 0 };
	}
}
