import type { ServerSocketMessage } from "@alchemy/shared/api";
import type { ServerAccess } from "@alchemy/shared/permissions";
import type { PlayersSnapshot } from "@alchemy/shared/players";
import { CONSOLE_SCROLLBACK_LINES, type Stats } from "@alchemy/shared/protocol";

import { RingBuffer } from "./ring-buffer";

export type ServerListener = (message: ServerSocketMessage) => void;

interface Subscriber {
	listener: ServerListener;
	/** Set for browser sockets: receives `access` frames for this user. */
	userId: string | null;
}

/**
 * In-process fan-out of per-server events to browser sockets, plus the
 * console scrollback and last-stats caches. Single API instance; a multi
 * instance deployment would back this with a pub/sub broker.
 */
export class ServerBus {
	private readonly listeners = new Map<string, Set<Subscriber>>();
	private readonly consoles = new Map<string, RingBuffer>();
	private readonly stats = new Map<string, Stats>();
	private readonly players = new Map<string, PlayersSnapshot>();

	/**
	 * Receive every frame of a server. Pass `userId` for a browser socket so
	 * it also receives that user's `access` frames ({@link publishAccess}).
	 */
	subscribe(
		serverId: string,
		listener: ServerListener,
		userId: string | null = null
	): () => void {
		let set = this.listeners.get(serverId);
		if (!set) {
			set = new Set();
			this.listeners.set(serverId, set);
		}
		const subscriber: Subscriber = { listener, userId };
		set.add(subscriber);
		return () => {
			const current = this.listeners.get(serverId);
			current?.delete(subscriber);
			if (current && current.size === 0) {
				this.listeners.delete(serverId);
			}
		};
	}

	subscriberCount(serverId: string): number {
		return this.listeners.get(serverId)?.size ?? 0;
	}

	/**
	 * Fan a frame out to every subscriber. `server` frames carry the owner's
	 * access; sockets re-map them to their own access before sending.
	 */
	publish(serverId: string, message: ServerSocketMessage): void {
		this.deliver(serverId, message, () => true);
	}

	/**
	 * A member's access changed (F5): only that user's sockets get the
	 * `access` frame; `null` means the membership was removed.
	 */
	publishAccess(
		serverId: string,
		userId: string,
		access: ServerAccess | null
	): void {
		this.deliver(
			serverId,
			{ access, type: "access" },
			(subscriber) => subscriber.userId === userId
		);
	}

	/** Every subscribed browser user of a server (e.g. to revoke on delete). */
	subscribedUsers(serverId: string): string[] {
		const users = new Set<string>();
		for (const subscriber of this.listeners.get(serverId) ?? []) {
			if (subscriber.userId) {
				users.add(subscriber.userId);
			}
		}
		return [...users];
	}

	setPlayers(serverId: string, players: PlayersSnapshot): void {
		this.players.set(serverId, players);
		this.publish(serverId, { players, type: "players" });
	}

	getPlayers(serverId: string): PlayersSnapshot | null {
		return this.players.get(serverId) ?? null;
	}

	private deliver(
		serverId: string,
		message: ServerSocketMessage,
		accept: (subscriber: Subscriber) => boolean
	): void {
		const set = this.listeners.get(serverId);
		if (!set) {
			return;
		}
		for (const subscriber of [...set]) {
			if (!accept(subscriber)) {
				continue;
			}
			try {
				subscriber.listener(message);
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
		this.players.delete(serverId);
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
