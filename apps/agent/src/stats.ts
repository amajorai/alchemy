import type {
	AgentEvent,
	GameRuntimeConfig,
	Stats,
} from "@alchemy/shared/protocol";
import type { DiskMonitor } from "./disk";
import type { GameManager } from "./game";
import { createLogger } from "./log";
import { queryA2s } from "./query/a2s";
import { type PlayerCount, queryMinecraft } from "./query/minecraft";
import { hostNetBytes } from "./runtime/procfs";

const log = createLogger("stats");

const IDLE_EMIT_INTERVAL_MS = 60_000;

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

export interface StatsCollectorOptions {
	/**
	 * Volume usage (statfs, v3 H9). Each sample also drives the `disk`
	 * threshold events; no recursive `du` runs on the data directory.
	 */
	disk: Pick<DiskMonitor, "sample">;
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
		const [usage, net, players, disk] = await Promise.all([
			game.usage(),
			hostNetBytes(),
			this.players(),
			this.options.disk.sample(),
		]);
		const stats: Stats = {
			cpuPercent: usage.cpuPercent,
			diskTotalBytes: disk?.totalBytes ?? 0,
			diskUsedBytes: disk?.usedBytes ?? 0,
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
