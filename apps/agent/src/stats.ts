import { lstat, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import type {
	AgentEvent,
	GameRuntimeConfig,
	Stats,
} from "@alchemy/shared/protocol";
import type { GameManager } from "./game";
import { createLogger } from "./log";
import { queryA2s } from "./query/a2s";
import { type PlayerCount, queryMinecraft } from "./query/minecraft";
import { hostNetBytes } from "./runtime/procfs";
import { exec } from "./util";

const log = createLogger("stats");

const DISK_USAGE_TTL_MS = 60_000;
const IDLE_EMIT_INTERVAL_MS = 60_000;
const WHITESPACE = /\s/;

/** Port the query protocol should hit. */
export function queryTarget(config: GameRuntimeConfig): number | null {
	if (config.query === "none") {
		return null;
	}
	if (config.queryPort) {
		return config.queryPort;
	}
	const protocol = config.query === "minecraft" ? "tcp" : "udp";
	return (
		config.ports.find((p) => p.protocol === protocol)?.port ??
		config.ports[0]?.port ??
		null
	);
}

async function walkSize(
	dir: string,
	budget: { left: number }
): Promise<number> {
	let total = 0;
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return 0;
	}
	for (const name of names) {
		budget.left -= 1;
		if (budget.left < 0) {
			return total;
		}
		const path = join(dir, name);
		try {
			const st = await lstat(path);
			total += st.blocks * 512;
			if (st.isDirectory()) {
				total += await walkSize(path, budget);
			}
		} catch {
			// Vanished.
		}
	}
	return total;
}

/** Bytes used by the data directory (du -sb, falling back to a bounded walk). */
export async function directorySize(dir: string): Promise<number> {
	const result = await exec(["du", "-s", "-B1", dir], { timeoutMs: 120_000 });
	if (result.code === 0) {
		const value = Number.parseInt(
			result.stdout.trim().split(WHITESPACE)[0] ?? "",
			10
		);
		if (Number.isFinite(value)) {
			return value;
		}
	}
	return walkSize(dir, { left: 500_000 });
}

export interface StatsCollectorOptions {
	dataDir: string;
	emit: (event: AgentEvent) => void;
	game: GameManager;
	intervalMs: number;
	/**
	 * Player counts for games without a query protocol (Bedrock), e.g. from
	 * the PlayerTracker's latest snapshot. Null when unknown.
	 */
	playerCounts?: () => PlayerCount | null;
	queryHost?: string;
}

/** Periodically samples resources + players, emits stats and idle events. */
export class StatsCollector {
	latest: Stats | null = null;
	private readonly options: StatsCollectorOptions;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private running = false;
	private disk: { at: number; used: number } | null = null;
	private diskPending: Promise<void> | null = null;
	private idleSince: number | null = null;
	private lastIdleEmit = 0;

	constructor(options: StatsCollectorOptions) {
		this.options = options;
	}

	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		const tick = async () => {
			try {
				await this.collect();
			} catch (error) {
				log.warn("stats collection failed", error);
			}
			if (this.running) {
				this.timer = setTimeout(tick, this.options.intervalMs);
			}
		};
		this.timer = setTimeout(tick, Math.min(1000, this.options.intervalMs));
	}

	stop(): void {
		this.running = false;
		if (this.timer) {
			clearTimeout(this.timer);
		}
	}

	private refreshDisk(): void {
		if (this.diskPending) {
			return;
		}
		this.diskPending = directorySize(this.options.dataDir)
			.then((used) => {
				this.disk = { at: Date.now(), used };
			})
			.catch(() => undefined)
			.finally(() => {
				this.diskPending = null;
			});
	}

	private players(): Promise<PlayerCount | null> {
		const { game } = this.options;
		const { config } = game;
		if (!config || game.state !== "running") {
			return Promise.resolve(null);
		}
		const port = queryTarget(config);
		if (port === null) {
			return Promise.resolve(this.options.playerCounts?.() ?? null);
		}
		const host = this.options.queryHost ?? "127.0.0.1";
		return config.query === "minecraft"
			? queryMinecraft(host, port)
			: queryA2s(host, port);
	}

	async collect(): Promise<Stats> {
		const { game } = this.options;
		if (!this.disk || Date.now() - this.disk.at > DISK_USAGE_TTL_MS) {
			this.refreshDisk();
			if (!this.disk) {
				await this.diskPending;
			}
		}
		const [usage, net, players, fsStats] = await Promise.all([
			game.usage(),
			hostNetBytes(),
			this.players(),
			statfs(this.options.dataDir).catch(() => null),
		]);
		const stats: Stats = {
			cpuPercent: usage.cpuPercent,
			diskTotalBytes: fsStats ? fsStats.blocks * fsStats.bsize : 0,
			diskUsedBytes: this.disk?.used ?? 0,
			memoryBytes: usage.memoryBytes,
			memoryLimitBytes: usage.memoryLimitBytes,
			netRxBytes: net.rx,
			netTxBytes: net.tx,
			players,
			timestamp: Date.now(),
			uptimeSeconds: game.uptimeSeconds,
		};
		this.latest = stats;
		this.options.emit({ event: "stats", stats });
		this.trackIdle(players);
		return stats;
	}

	private trackIdle(players: PlayerCount | null): void {
		const now = Date.now();
		if (this.options.game.state !== "running" || players?.online !== 0) {
			this.idleSince = null;
			return;
		}
		this.idleSince ??= now;
		if (
			now - this.lastIdleEmit >= IDLE_EMIT_INTERVAL_MS &&
			now - this.idleSince >= IDLE_EMIT_INTERVAL_MS
		) {
			this.lastIdleEmit = now;
			this.options.emit({
				event: "idle",
				idleSeconds: Math.floor((now - this.idleSince) / 1000),
			});
		}
	}
}
