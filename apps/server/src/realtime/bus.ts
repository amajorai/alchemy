import type { ServerSocketMessage } from "@alchemy/shared/api";
import type { ServerAccess } from "@alchemy/shared/permissions";
import type { PlayersSnapshot } from "@alchemy/shared/players";
import { CONSOLE_SCROLLBACK_LINES, type Stats } from "@alchemy/shared/protocol";

import { RingBuffer } from "./ring-buffer";

export type DiskFrame = Extract<ServerSocketMessage, { type: "disk" }>;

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
	private readonly disks = new Map<string, DiskFrame>();
	private readonly accessListeners = new Set<
		(serverId: string, userId: string, access: ServerAccess | null) => void
	>();

	private readonly keyListeners = new Set<(keyId: string) => void>();
	private readonly sessionListeners = new Set<(userId: string) => void>();

	private readonly publicListeners = new Set<(labels: string[]) => void>();

	/**
	 * Observe changes to what a public status page may show (v4 F12: page
	 * turned off, label released or changed, server deleted), so cached
	 * public responses for those labels are dropped at once. In-process:
	 * other API instances fall back to the short cache TTL.
	 */
	onPublicStatusChange(listener: (labels: string[]) => void): () => void {
		this.publicListeners.add(listener);
		return () => {
			this.publicListeners.delete(listener);
		};
	}

	/** The public page of these labels changed (null / empty labels are ignored). */
	publishPublicStatusChange(
		labels: readonly (string | null | undefined)[]
	): void {
		const list = labels.filter((label): label is string => Boolean(label));
		if (list.length === 0) {
			return;
		}
		for (const listener of [...this.publicListeners]) {
			try {
				listener(list);
			} catch {
				// A listener must not break the others.
			}
		}
	}

	/**
	 * Observe API key changes (v4 F3: deleted, disabled or rescoped), so
	 * sockets opened with the key re-check it at once. Returns the
	 * unsubscribe function.
	 */
	onKeyChange(listener: (keyId: string) => void): () => void {
		this.keyListeners.add(listener);
		return () => {
			this.keyListeners.delete(listener);
		};
	}

	/**
	 * v6: observe session revocations of a user (revoke one / others,
	 * password reset), so sockets opened with a session re-check it at once.
	 */
	onSessionsRevoked(listener: (userId: string) => void): () => void {
		this.sessionListeners.add(listener);
		return () => {
			this.sessionListeners.delete(listener);
		};
	}

	/** Sessions of `userId` were deleted. */
	publishSessionsRevoked(userId: string): void {
		for (const listener of [...this.sessionListeners]) {
			try {
				listener(userId);
			} catch {
				// A listener must not break the others.
			}
		}
	}

	/** An API key was deleted, disabled or rescoped. */
	publishKeyChange(keyId: string): void {
		for (const listener of [...this.keyListeners]) {
			try {
				listener(keyId);
			} catch {
				// A listener must not break the others.
			}
		}
	}

	/**
	 * Observe membership changes in-process (v4 F9: SFTP sessions of the
	 * member are closed). Returns the unsubscribe function.
	 */
	onAccessChange(
		listener: (
			serverId: string,
			userId: string,
			access: ServerAccess | null
		) => void
	): () => void {
		this.accessListeners.add(listener);
		return () => {
			this.accessListeners.delete(listener);
		};
	}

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
		for (const listener of [...this.accessListeners]) {
			try {
				listener(serverId, userId, access);
			} catch {
				// Observers never affect the change itself.
			}
		}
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

	/** Latest disk threshold state (v3 H9); replayed to sockets after `init`. */
	setDisk(serverId: string, frame: DiskFrame): void {
		this.disks.set(serverId, frame);
		this.publish(serverId, frame);
	}

	getDisk(serverId: string): DiskFrame | null {
		return this.disks.get(serverId) ?? null;
	}

	/**
	 * Forget the disk state when a new agent session starts (hello): the agent
	 * re-announces a still-raised level after `welcome`. Open sockets showing a
	 * raised level get a `level: null` frame so no stale banner survives a wake
	 * or a Volume grow.
	 */
	clearDisk(serverId: string): void {
		const previous = this.disks.get(serverId);
		if (!previous) {
			return;
		}
		this.disks.delete(serverId);
		if (previous.level !== null) {
			this.publish(serverId, {
				at: new Date().toISOString(),
				level: null,
				type: "disk",
				usedPct: previous.usedPct,
			});
		}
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
		this.disks.delete(serverId);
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
