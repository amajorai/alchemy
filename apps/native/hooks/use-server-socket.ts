import {
	type ClientSocketMessage,
	type GameServerDto,
	type ServerSocketMessage,
	ServerSocketMessageSchema,
} from "@alchemy/shared/api";
import type { PlayersSnapshot } from "@alchemy/shared/players";
import type { PowerState, Stats } from "@alchemy/shared/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import { getAuthHeaders, serverSocketUrl } from "@/lib/api";
import { BackupStatusTracker } from "@/lib/backups";
import type { DiskFrame } from "@/lib/disk";
import { stripAnsi } from "@/lib/format";
import { JobStatusTracker } from "@/lib/jobs";

/** Console lines kept in memory on the device. */
const MAX_CONSOLE_LINES = 1000;
const PING_INTERVAL_MS = 25_000;
const MAX_BACKOFF_MS = 15_000;
/** WebSocket close code sent after the user's membership was removed (F5). */
const ACCESS_REMOVED_CLOSE_CODE = 4403;
/** WebSocket close codes the server uses for auth/access failures. */
const FATAL_CLOSE_CODES = new Set([
	1008,
	4001,
	4003,
	4004,
	ACCESS_REMOVED_CLOSE_CODE,
]);

/**
 * React Native's WebSocket accepts a third `options` argument with request
 * headers (used to send the Better Auth cookie); the DOM typings don't know it.
 */
type NativeWebSocketConstructor = new (
	url: string,
	protocols: string | string[] | null,
	options: { headers: Record<string, string> }
) => WebSocket;

export type SocketConnection = "connecting" | "open" | "closed";

export interface ConsoleLine {
	id: number;
	text: string;
}

export interface ServerSocketState {
	/** True once the server told us our membership was removed (`access: null`). */
	accessRevoked: boolean;
	/**
	 * Bumped when a backup record changes (v4 `backupRecord` frames, or a
	 * new status on a v2 `backup` progress frame), so the backups section
	 * can refetch. Only sockets with the `backups` permission get them.
	 */
	backupsVersion: number;
	connection: SocketConnection;
	consoleLines: ConsoleLine[];
	/**
	 * Latest `disk` frame (v3 H9, agents with "disk-events"); null until one
	 * arrives on this connection.
	 */
	disk: DiskFrame | null;
	install: { message: string; progress: number } | null;
	/**
	 * Bumped whenever a provisioning job appears or changes status (`job`
	 * frames), so the screen can refetch the job summaries.
	 */
	jobsVersion: number;
	lastError: string | null;
	/** Latest player list pushed by the server (only with the `players` permission). */
	players: PlayersSnapshot | null;
	powerState: PowerState | null;
	server: GameServerDto | null;
	stats: Stats | null;
}

const INITIAL_STATE: ServerSocketState = {
	accessRevoked: false,
	backupsVersion: 0,
	connection: "connecting",
	consoleLines: [],
	disk: null,
	install: null,
	jobsVersion: 0,
	lastError: null,
	players: null,
	powerState: null,
	server: null,
	stats: null,
};

/**
 * Live connection to `/api/servers/:id/ws`: console scrollback + stream,
 * stats, power state and server DTO updates, with automatic reconnects
 * (exponential backoff) and app foreground/background handling.
 */
export function useServerSocket(serverId: string, enabled: boolean) {
	const [state, setState] = useState<ServerSocketState>(INITIAL_STATE);
	const socketRef = useRef<WebSocket | null>(null);
	const lineId = useRef(0);

	const toLines = useCallback(
		(lines: string[]): ConsoleLine[] =>
			lines.flatMap((raw) =>
				stripAnsi(raw)
					.split("\n")
					.map((text) => {
						lineId.current += 1;
						return { id: lineId.current, text };
					})
			),
		[]
	);

	useEffect(() => {
		if (!(enabled && serverId)) {
			return;
		}
		let disposed = false;
		let attempt = 0;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let pingTimer: ReturnType<typeof setInterval> | null = null;
		let fatal = false;
		const jobStatuses = new JobStatusTracker();
		const backupStatuses = new BackupStatusTracker();
		const bumpBackups = () =>
			setState((prev) => ({
				...prev,
				backupsVersion: prev.backupsVersion + 1,
			}));

		const clearTimers = () => {
			if (reconnectTimer) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			if (pingTimer) {
				clearInterval(pingTimer);
				pingTimer = null;
			}
		};

		/**
		 * `job` / `backup` / `backupRecord` frames only bump a version so the
		 * screen refetches. Progress frames (one per log line for settings
		 * holders) count only when an item appears or changes status; checked
		 * outside the state updater, which React may run twice.
		 */
		const handleRefetchFrame = (message: ServerSocketMessage): boolean => {
			switch (message.type) {
				case "job":
					if (jobStatuses.changed(message.jobId, message.status)) {
						setState((prev) => ({
							...prev,
							jobsVersion: prev.jobsVersion + 1,
						}));
					}
					return true;
				case "backupRecord":
					bumpBackups();
					return true;
				case "backup":
					if (
						backupStatuses.changed(message.backup.id, message.backup.status)
					) {
						bumpBackups();
					}
					return true;
				default:
					return false;
			}
		};

		const handleMessage = (data: unknown) => {
			if (typeof data !== "string") {
				return;
			}
			let json: unknown;
			try {
				json = JSON.parse(data);
			} catch {
				return;
			}
			const parsed = ServerSocketMessageSchema.safeParse(json);
			if (!parsed.success) {
				return;
			}
			const message = parsed.data;
			if (handleRefetchFrame(message)) {
				return;
			}
			setState((prev) => {
				switch (message.type) {
					case "init":
						return {
							...prev,
							consoleLines: toLines(message.consoleLines).slice(
								-MAX_CONSOLE_LINES
							),
							// A still-raised disk level is replayed right after init.
							disk: null,
							lastError: null,
							powerState: message.server.powerState,
							server: message.server,
							stats: message.stats,
						};
					case "console":
						return {
							...prev,
							consoleLines: [
								...prev.consoleLines,
								...toLines(message.lines),
							].slice(-MAX_CONSOLE_LINES),
						};
					case "stats":
						return { ...prev, stats: message.stats };
					case "power":
						return {
							...prev,
							install: message.state === "installing" ? prev.install : null,
							powerState: message.state,
						};
					case "server":
						return {
							...prev,
							powerState: message.server.powerState ?? prev.powerState,
							server: message.server,
						};
					case "install":
						return {
							...prev,
							install: {
								message: message.message,
								progress: message.progress,
							},
						};
					case "error":
						return { ...prev, lastError: message.message };
					case "players":
						return { ...prev, players: message.players };
					case "disk":
						return {
							...prev,
							disk: {
								at: message.at,
								level: message.level,
								usedPct: message.usedPct,
							},
						};

					case "access":
						if (message.access === null) {
							return { ...prev, accessRevoked: true };
						}
						return {
							...prev,
							server: prev.server
								? { ...prev.server, access: message.access }
								: prev.server,
						};
					default:
						return prev;
				}
			});
		};

		const connect = async () => {
			if (disposed) {
				return;
			}
			setState((prev) => ({ ...prev, connection: "connecting" }));
			let socket: WebSocket;
			try {
				const url = serverSocketUrl(serverId);
				if (Platform.OS === "web") {
					socket = new WebSocket(url);
				} else {
					const headers = await getAuthHeaders();
					if (disposed) {
						return;
					}
					const NativeWebSocket =
						WebSocket as unknown as NativeWebSocketConstructor;
					socket = new NativeWebSocket(url, null, { headers });
				}
			} catch (error) {
				setState((prev) => ({
					...prev,
					connection: "closed",
					lastError:
						error instanceof Error ? error.message : "Unable to connect",
				}));
				scheduleReconnect();
				return;
			}
			socketRef.current = socket;

			socket.onopen = () => {
				attempt = 0;
				setState((prev) => ({ ...prev, connection: "open", lastError: null }));
				pingTimer = setInterval(() => {
					if (socket.readyState === WebSocket.OPEN) {
						const ping: ClientSocketMessage = { type: "ping" };
						socket.send(JSON.stringify(ping));
					}
				}, PING_INTERVAL_MS);
			};
			socket.onmessage = (event) => handleMessage(event.data);
			socket.onerror = () => {
				// onclose follows; reconnect is scheduled there.
			};
			socket.onclose = (event) => {
				if (pingTimer) {
					clearInterval(pingTimer);
					pingTimer = null;
				}
				if (socketRef.current === socket) {
					socketRef.current = null;
				}
				if (disposed) {
					return;
				}
				if (FATAL_CLOSE_CODES.has(event.code)) {
					fatal = true;
					const revoked = event.code === ACCESS_REMOVED_CLOSE_CODE;
					setState((prev) => ({
						...prev,
						accessRevoked: prev.accessRevoked || revoked,
						connection: "closed",
						lastError: revoked
							? null
							: event.reason || "Not allowed to open this console",
					}));
					return;
				}
				setState((prev) => ({ ...prev, connection: "closed" }));
				scheduleReconnect();
			};
		};

		const scheduleReconnect = () => {
			if (disposed || fatal || reconnectTimer) {
				return;
			}
			const delay = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
			attempt += 1;
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				connect();
			}, delay);
		};

		const closeSocket = () => {
			clearTimers();
			const socket = socketRef.current;
			socketRef.current = null;
			if (socket) {
				socket.onclose = null;
				socket.close();
			}
		};

		connect();

		const subscription = AppState.addEventListener("change", (next) => {
			if (next === "active") {
				if (!(socketRef.current || reconnectTimer)) {
					attempt = 0;
					fatal = false;
					connect();
				}
			} else if (next === "background") {
				closeSocket();
				setState((prev) => ({ ...prev, connection: "closed" }));
			}
		});

		return () => {
			disposed = true;
			subscription.remove();
			closeSocket();
		};
	}, [serverId, enabled, toLines]);

	/** Send a console command over the socket; returns false if not connected. */
	const sendCommand = useCallback((command: string): boolean => {
		const socket = socketRef.current;
		if (!socket || socket.readyState !== WebSocket.OPEN) {
			return false;
		}
		const frame: ClientSocketMessage = { command, type: "command" };
		socket.send(JSON.stringify(frame));
		return true;
	}, []);

	/** Echo a local line into the console (e.g. the command the user typed). */
	const appendLocal = useCallback(
		(text: string) => {
			setState((prev) => ({
				...prev,
				consoleLines: [...prev.consoleLines, ...toLines([text])].slice(
					-MAX_CONSOLE_LINES
				),
			}));
		},
		[toLines]
	);

	const clearConsole = useCallback(() => {
		setState((prev) => ({ ...prev, consoleLines: [] }));
	}, []);

	return { ...state, appendLocal, clearConsole, sendCommand };
}
