import type { ServerSocketMessage } from "@alchemy/shared/api";
import { CONSOLE_SCROLLBACK_LINES, type Stats } from "@alchemy/shared/protocol";

import { RingBuffer } from "./ring-buffer";

export type ServerListener = (message: ServerSocketMessage) => void;

/**
 * In-process fan-out of per-server events to browser sockets, plus the
 * console scrollback and last-stats caches. Single API instance; a multi
 * instance deployment would back this with a pub/sub broker.
 */
export class ServerBus {
	private readonly listeners = new Map<string, Set<ServerListener>>();
	private readonly consoles = new Map<string, RingBuffer>();
	private readonly stats = new Map<string, Stats>();

	subscribe(serverId: string, listener: ServerListener): () => void {
		let set = this.listeners.get(serverId);
		if (!set) {
			set = new Set();
			this.listeners.set(serverId, set);
		}
		set.add(listener);
		return () => {
			const current = this.listeners.get(serverId);
			current?.delete(listener);
			if (current && current.size === 0) {
				this.listeners.delete(serverId);
			}
		};
	}

	subscriberCount(serverId: string): number {
		return this.listeners.get(serverId)?.size ?? 0;
	}

	publish(serverId: string, message: ServerSocketMessage): void {
		const set = this.listeners.get(serverId);
		if (!set) {
			return;
		}
		for (const listener of [...set]) {
			try {
				listener(message);
			} catch {
				// A broken subscriber must never affect the others.
			}
		}
	}

	appendConsole(serverId: string, lines: string[]): void {
		if (lines.length === 0) {
			return;
		}
		this.consoleBuffer(serverId).push(...lines);
		this.publish(serverId, { lines, type: "console" });
	}

	/** Seed the scrollback (e.g. from `console.history`) without broadcasting. */
	seedConsole(serverId: string, lines: string[]): void {
		this.consoleBuffer(serverId).replace(lines);
	}

	consoleTail(serverId: string, count?: number): string[] {
		return this.consoles.get(serverId)?.tail(count) ?? [];
	}

	consoleSize(serverId: string): number {
		return this.consoles.get(serverId)?.size ?? 0;
	}

	setStats(serverId: string, stats: Stats): void {
		this.stats.set(serverId, stats);
		this.publish(serverId, { stats, type: "stats" });
	}

	getStats(serverId: string): Stats | null {
		return this.stats.get(serverId) ?? null;
	}

	/** Forget caches for a destroyed server. */
	clear(serverId: string): void {
		this.consoles.delete(serverId);
		this.stats.delete(serverId);
	}

	private consoleBuffer(serverId: string): RingBuffer {
		let buffer = this.consoles.get(serverId);
		if (!buffer) {
			buffer = new RingBuffer(CONSOLE_SCROLLBACK_LINES);
			this.consoles.set(serverId, buffer);
		}
		return buffer;
	}
}
