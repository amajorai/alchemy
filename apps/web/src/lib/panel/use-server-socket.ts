"use client";

import {
	type ClientSocketMessage,
	type GameServerDto,
	type JobDetailDto,
	type PowerAction,
	type ServerSocketMessage,
	ServerSocketMessageSchema,
} from "@alchemy/shared/api";
import type {
	BackupRecordDto,
	BackupsResponse,
} from "@alchemy/shared/backups-offsite";
import type { ServerAccess } from "@alchemy/shared/permissions";
import type { PlayersSnapshot } from "@alchemy/shared/players";
import type { Backup, PowerState, Stats } from "@alchemy/shared/protocol";
import type { SchedulesResponse } from "@alchemy/shared/schedules";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
import { routes } from "@/lib/routes";
import { mergeBackupRecord, mergeLocalBackup } from "./backups";
import { formatLocalEcho, mergeConsoleHistory } from "./console";
import {
	applyJobFrameToDetail,
	isTerminalJobStatus,
	type JobFrame,
	type JobListResponse,
	mergeJobFrame,
} from "./jobs";
import {
	type DiskAlert,
	POWER_WAIT_TIMEOUT_MS,
	type PowerOutcome,
	powerOutcome,
} from "./live-state";
import { panelKeys } from "./queries";
import { mergeSchedule } from "./schedule-steps";
import { appendStats, type StatsPoint } from "./stats-history";

/** Lines of console scrollback kept in the browser. */
export const CONSOLE_BUFFER_LINES = 5000;
const PING_INTERVAL_MS = 25_000;
/** Close code the API uses after removing the caller's membership (F5). */
const ACCESS_REVOKED_CLOSE_CODE = 4403;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 15_000;

export type ConsoleEvent =
	| { type: "reset"; lines: string[] }
	| { type: "append"; lines: string[] };
export type ConsoleListener = (event: ConsoleEvent) => void;

export interface InstallProgress {
	message: string;
	/** 0..1 */
	progress: number;
	updatedAt: number;
}

export interface LiveJob {
	/** Log text appended over the socket since the page loaded. */
	logAppend: string;
	status: string;
}

export type SocketStatus = "connecting" | "open" | "closed";

/** Result of {@link ServerSocketValue.waitForPower}. */
export type PowerWaitResult = Exclude<PowerOutcome, "pending"> | "timeout";

export interface ServerSocketValue {
	/** Clear the local console buffer (does not affect the server). */
	clearConsole: () => void;
	connected: boolean;
	/**
	 * Latest disk threshold frame (v3 H9, agents with "disk-events"); null
	 * until one arrives or once usage fell back below every threshold.
	 */
	disk: DiskAlert | null;
	/**
	 * Append a local echo of a sent command (`> cmd`, dimmed) to the console
	 * buffer (v4 U5); only this browser sees it.
	 */
	echoCommand: (command: string) => void;
	/** Snapshot of the current console buffer. */
	getConsoleLines: () => string[];
	install: InstallProgress | null;
	jobs: Record<string, LiveJob>;
	/**
	 * Merge a longer server history in front of the buffer (v7 P5 "Load
	 * more history"); listeners get a "reset" with the merged lines.
	 */
	loadConsoleHistory: (history: string[]) => void;
	powerState: PowerState | null;
	/** Force an immediate reconnect (e.g. from a "Retry" button). */
	reconnect: () => void;
	/** Number of reconnect attempts since the last successful connection. */
	reconnectAttempt: number;
	sendCommand: (command: string) => Promise<void>;
	sendPower: (action: PowerAction) => Promise<void>;
	server: GameServerDto | null;
	stats: Stats | null;
	statsHistory: StatsPoint[];
	status: SocketStatus;
	/** Subscribe to console output. The listener first receives a "reset" with the current buffer. */
	subscribeConsole: (listener: ConsoleListener) => () => void;
	/**
	 * Resolve once the game's power state settles `action` (v3 U4): running
	 * after start/restart, stopped after stop/kill, "failed" on a crash, or
	 * "timeout" after `timeoutMs` without a matching state.
	 */
	waitForPower: (
		action: PowerAction,
		timeoutMs?: number
	) => Promise<PowerWaitResult>;
}

type PowerWaiter = (state: PowerState | null) => void;

export const ServerSocketContext = createContext<ServerSocketValue | null>(
	null
);

/** Access the panel's shared live socket (must be inside the server panel layout). */
export function useServerSocket(): ServerSocketValue {
	const value = useContext(ServerSocketContext);
	if (!value) {
		throw new Error(
			"useServerSocket must be used inside <ServerPanelProvider>"
		);
	}
	return value;
}

function parseFrame(raw: unknown): ServerSocketMessage | null {
	if (typeof raw !== "string") {
		return null;
	}
	try {
		const parsed = ServerSocketMessageSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function backoffDelay(attempt: number): number {
	const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
	// Full jitter in the upper half avoids reconnect stampedes after a deploy.
	return Math.round(exp / 2 + Math.random() * (exp / 2));
}

function updateServerCache(
	queryClient: QueryClient,
	id: string,
	server: GameServerDto
) {
	queryClient.setQueryData(queryKeys.server(id), server);
	queryClient.setQueryData<{ servers: GameServerDto[] }>(
		queryKeys.servers,
		(prev) =>
			prev
				? {
						servers: prev.servers.map((s) => (s.id === server.id ? server : s)),
					}
				: prev
	);
}

function applyJobFrame(
	queryClient: QueryClient,
	id: string,
	frame: JobFrame
): boolean {
	let found = false;
	queryClient.setQueryData<JobListResponse>(panelKeys.jobs(id), (prev) => {
		if (!prev) {
			return prev;
		}
		const { found: matched, next } = mergeJobFrame(prev, frame);
		found = matched;
		return next;
	});
	// The expanded job's full log (v3 H7) gets the live tail too.
	queryClient.setQueryData<JobDetailDto>(
		panelKeys.jobDetail(id, frame.jobId),
		(prev) => (prev ? applyJobFrameToDetail(prev, frame) : prev)
	);
	if (isTerminalJobStatus(frame.status)) {
		// Refetch the canonical (flushed) log once the job is done.
		queryClient.invalidateQueries({
			exact: true,
			queryKey: panelKeys.jobDetail(id, frame.jobId),
		});
	}
	return found;
}

function applyBackupFrame(
	queryClient: QueryClient,
	id: string,
	backup: Backup
): boolean {
	let found = false;
	queryClient.setQueryData<BackupsResponse>(panelKeys.backups(id), (prev) => {
		const result = mergeLocalBackup(prev, backup);
		({ found } = result);
		return result.next;
	});
	return found;
}

/** v4 F2 `backupRecord` frame: offsite progress, fetches and deletions. */
function applyBackupRecordFrame(
	queryClient: QueryClient,
	id: string,
	record: BackupRecordDto,
	deleted: boolean
): boolean {
	let found = false;
	queryClient.setQueryData<BackupsResponse>(panelKeys.backups(id), (prev) => {
		const result = mergeBackupRecord(prev, record, deleted);
		({ found } = result);
		return result.next;
	});
	return found;
}

function applyAccessFrame(
	queryClient: QueryClient,
	id: string,
	access: ServerAccess
) {
	queryClient.setQueryData<GameServerDto>(queryKeys.server(id), (prev) =>
		prev ? { ...prev, access } : prev
	);
	queryClient.setQueryData<{ servers: GameServerDto[] }>(
		queryKeys.servers,
		(prev) =>
			prev
				? {
						servers: prev.servers.map((s) =>
							s.id === id ? { ...s, access } : s
						),
					}
				: prev
	);
}

/**
 * Owns the single WebSocket for a server panel. Use once (in the layout) and
 * share the result through `ServerSocketContext`.
 */
export function useServerSocketConnection(
	id: string,
	enabled: boolean
): ServerSocketValue {
	const queryClient = useQueryClient();
	const router = useRouter();
	const [status, setStatus] = useState<SocketStatus>("connecting");
	/** Set once the membership was removed; stops reconnecting. */
	const revokedRef = useRef<boolean>(false);
	const [server, setServer] = useState<GameServerDto | null>(null);
	const [powerState, setPowerState] = useState<PowerState | null>(null);
	const [stats, setStats] = useState<Stats | null>(null);
	const [statsHistory, setStatsHistory] = useState<StatsPoint[]>([]);
	const [install, setInstall] = useState<InstallProgress | null>(null);
	const [jobs, setJobs] = useState<Record<string, LiveJob>>({});
	const [disk, setDisk] = useState<DiskAlert | null>(null);
	const powerStateRef = useRef<PowerState | null>(null);
	const powerWaitersRef = useRef(new Set<PowerWaiter>());
	const [reconnectAttempt, setReconnectAttempt] = useState(0);
	const [reconnectNonce, setReconnectNonce] = useState(0);

	const socketRef = useRef<WebSocket | null>(null);
	const consoleRef = useRef<string[]>([]);
	const listenersRef = useRef(new Set<ConsoleListener>());
	const lastStatsRef = useRef<Stats | null>(null);

	const emitConsole = useCallback((event: ConsoleEvent) => {
		for (const listener of listenersRef.current) {
			listener(event);
		}
	}, []);

	const pushStats = useCallback((sample: Stats) => {
		setStats(sample);
		setStatsHistory((prev) => appendStats(prev, sample, lastStatsRef.current));
		lastStatsRef.current = sample;
	}, []);

	const notifyPower = useCallback((state: PowerState | null) => {
		powerStateRef.current = state;
		for (const waiter of powerWaitersRef.current) {
			waiter(state);
		}
	}, []);

	const applyServer = useCallback(
		(next: GameServerDto) => {
			setServer(next);
			setPowerState(next.powerState);
			notifyPower(next.powerState);
			updateServerCache(queryClient, id, next);
		},
		[id, notifyPower, queryClient]
	);

	const appendConsole = useCallback(
		(lines: string[]) => {
			if (lines.length === 0) {
				return;
			}
			const next = consoleRef.current.concat(lines);
			consoleRef.current =
				next.length > CONSOLE_BUFFER_LINES
					? next.slice(next.length - CONSOLE_BUFFER_LINES)
					: next;
			emitConsole({ lines, type: "append" });
		},
		[emitConsole]
	);

	const applyJob = useCallback(
		(frame: { jobId: string; logAppend: string; status: string }) => {
			setJobs((prev) => ({
				...prev,
				[frame.jobId]: {
					logAppend: (prev[frame.jobId]?.logAppend ?? "") + frame.logAppend,
					status: frame.status,
				},
			}));
			if (!applyJobFrame(queryClient, id, frame)) {
				queryClient.invalidateQueries({ queryKey: panelKeys.jobs(id) });
			}
		},
		[id, queryClient]
	);

	const applyBackup = useCallback(
		(backup: Backup) => {
			if (!applyBackupFrame(queryClient, id, backup)) {
				queryClient.invalidateQueries({ queryKey: panelKeys.backups(id) });
			}
			if (backup.status === "failed") {
				const reason = backup.error ? `: ${backup.error}` : "";
				toast.error(`Backup "${backup.name}" failed${reason}`);
			}
		},
		[id, queryClient]
	);

	const applyPower = useCallback(
		(state: PowerState) => {
			setPowerState(state);
			notifyPower(state);
			queryClient.setQueryData<GameServerDto>(queryKeys.server(id), (prev) =>
				prev ? { ...prev, powerState: state } : prev
			);
			if (state !== "installing") {
				setInstall(null);
			}
			if (state === "crashed") {
				// v7 P1: a new incident (and `lastCrash`) follows the crash.
				queryClient.invalidateQueries({
					exact: true,
					queryKey: queryKeys.server(id),
				});
				queryClient.invalidateQueries({ queryKey: panelKeys.crashes(id) });
			}
		},
		[id, notifyPower, queryClient]
	);

	const applyAccess = useCallback(
		(access: ServerAccess | null) => {
			if (access) {
				applyAccessFrame(queryClient, id, access);
				return;
			}
			revokedRef.current = true;
			toast.error("Your access was removed");
			queryClient.removeQueries({ queryKey: queryKeys.server(id) });
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.servers,
			});
			router.replace(routes.dashboard);
		},
		[id, queryClient, router]
	);

	const handleFrame = useCallback(
		(frame: ServerSocketMessage) => {
			switch (frame.type) {
				case "init":
					consoleRef.current = frame.consoleLines.slice(-CONSOLE_BUFFER_LINES);
					emitConsole({ lines: consoleRef.current, type: "reset" });
					applyServer(frame.server);
					if (frame.stats) {
						pushStats(frame.stats);
					}
					// A still-raised disk level is replayed right after init.
					setDisk(null);
					return;
				case "console":
					appendConsole(frame.lines);
					return;
				case "stats":
					pushStats(frame.stats);
					return;
				case "power":
					applyPower(frame.state);
					return;
				case "server":
					applyServer(frame.server);
					// Jobs and activity may have changed with the status transition.
					queryClient.invalidateQueries({ queryKey: panelKeys.jobs(id) });
					queryClient.invalidateQueries({ queryKey: panelKeys.activity(id) });
					queryClient.invalidateQueries({ queryKey: panelKeys.crashes(id) });
					queryClient.invalidateQueries({
						exact: true,
						queryKey: queryKeys.servers,
					});
					return;
				case "install":
					setInstall({
						message: frame.message,
						progress: frame.progress,
						updatedAt: Date.now(),
					});
					return;
				case "job":
					applyJob(frame);
					return;
				case "backup":
					applyBackup(frame.backup);
					return;
				case "backupRecord":
					if (
						!(
							applyBackupRecordFrame(
								queryClient,
								id,
								frame.record,
								frame.deleted
							) || frame.deleted
						)
					) {
						queryClient.invalidateQueries({ queryKey: panelKeys.backups(id) });
					}
					if (frame.record.status === "failed" && frame.record.error) {
						toast.error(
							`Backup "${frame.record.name}" failed: ${frame.record.error}`
						);
					}
					return;
				case "error":
					toast.error(frame.message);
					return;
				case "players":
					queryClient.setQueryData<PlayersSnapshot>(
						panelKeys.players(id),
						frame.players
					);
					return;
				case "schedule":
					queryClient.setQueryData<SchedulesResponse>(
						panelKeys.schedules(id),
						(prev) => mergeSchedule(prev, frame.schedule)
					);
					return;
				case "access":
					applyAccess(frame.access);
					return;
				case "disk":
					setDisk(
						frame.level === null
							? null
							: { at: frame.at, level: frame.level, usedPct: frame.usedPct }
					);
					queryClient.invalidateQueries({ queryKey: panelKeys.activity(id) });
					return;
				default:
					return;
			}
		},
		[
			appendConsole,
			applyAccess,
			applyBackup,
			applyJob,
			applyPower,
			applyServer,
			emitConsole,
			id,
			pushStats,
			queryClient,
		]
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reconnectNonce intentionally forces a fresh connection.
	useEffect(() => {
		if (!enabled) {
			setStatus("closed");
			return;
		}
		let disposed = false;
		let attempt = 0;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let pingTimer: ReturnType<typeof setInterval> | undefined;

		const scheduleReconnect = () => {
			if (disposed || revokedRef.current) {
				return;
			}
			const delay = backoffDelay(attempt);
			attempt += 1;
			setReconnectAttempt(attempt);
			retryTimer = setTimeout(connect, delay);
		};

		function connect() {
			if (disposed) {
				return;
			}
			clearTimeout(retryTimer);
			setStatus("connecting");
			let ws: WebSocket;
			try {
				ws = new WebSocket(api.socketUrl(id));
			} catch {
				scheduleReconnect();
				return;
			}
			socketRef.current = ws;
			ws.onopen = () => {
				if (disposed) {
					return;
				}
				attempt = 0;
				setReconnectAttempt(0);
				setStatus("open");
				clearInterval(pingTimer);
				pingTimer = setInterval(() => {
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(
							JSON.stringify({ type: "ping" } satisfies ClientSocketMessage)
						);
					}
				}, PING_INTERVAL_MS);
			};
			ws.onmessage = (event) => {
				const frame = parseFrame(event.data);
				if (frame) {
					handleFrame(frame);
				}
			};
			ws.onclose = (event) => {
				clearInterval(pingTimer);
				if (socketRef.current === ws) {
					socketRef.current = null;
				}
				if (disposed) {
					return;
				}
				setStatus("closed");
				if (revokedRef.current) {
					return;
				}
				if (event.code === ACCESS_REVOKED_CLOSE_CODE) {
					handleFrame({ access: null, type: "access" });
					return;
				}
				// The upgrade may have been rejected (401/404); refresh the server
				// query so the shell can stop reconnecting on auth/not-found errors.
				queryClient.invalidateQueries({
					exact: true,
					queryKey: queryKeys.server(id),
				});
				scheduleReconnect();
			};
			ws.onerror = () => {
				// onclose follows; nothing to do here.
			};
		}

		const reconnectNow = () => {
			if (disposed) {
				return;
			}
			const { current } = socketRef;
			if (
				current &&
				(current.readyState === WebSocket.OPEN ||
					current.readyState === WebSocket.CONNECTING)
			) {
				return;
			}
			attempt = 0;
			connect();
		};
		const onVisible = () => {
			if (document.visibilityState === "visible") {
				reconnectNow();
			}
		};

		connect();
		window.addEventListener("online", reconnectNow);
		document.addEventListener("visibilitychange", onVisible);

		return () => {
			disposed = true;
			clearTimeout(retryTimer);
			clearInterval(pingTimer);
			window.removeEventListener("online", reconnectNow);
			document.removeEventListener("visibilitychange", onVisible);
			const ws = socketRef.current;
			socketRef.current = null;
			if (ws) {
				ws.onclose = null;
				ws.onmessage = null;
				ws.onopen = null;
				ws.close(1000, "panel closed");
			}
		};
	}, [enabled, handleFrame, id, queryClient, reconnectNonce]);

	const subscribeConsole = useCallback((listener: ConsoleListener) => {
		listenersRef.current.add(listener);
		listener({ lines: consoleRef.current, type: "reset" });
		return () => {
			listenersRef.current.delete(listener);
		};
	}, []);

	const getConsoleLines = useCallback(() => consoleRef.current, []);

	const echoCommand = useCallback(
		(command: string) => appendConsole([formatLocalEcho(command)]),
		[appendConsole]
	);

	const loadConsoleHistory = useCallback(
		(history: string[]) => {
			consoleRef.current = mergeConsoleHistory(
				history,
				consoleRef.current,
				CONSOLE_BUFFER_LINES
			);
			emitConsole({ lines: consoleRef.current, type: "reset" });
		},
		[emitConsole]
	);

	const clearConsole = useCallback(() => {
		consoleRef.current = [];
		emitConsole({ lines: [], type: "reset" });
	}, [emitConsole]);

	const sendCommand = useCallback(
		async (command: string) => {
			const trimmed = command.trim();
			if (!trimmed) {
				return;
			}
			const ws = socketRef.current;
			if (ws && ws.readyState === WebSocket.OPEN) {
				ws.send(
					JSON.stringify({
						command: trimmed,
						type: "command",
					} satisfies ClientSocketMessage)
				);
				return;
			}
			await api.command(id, trimmed);
		},
		[id]
	);

	const sendPower = useCallback(
		async (action: PowerAction) => {
			// REST (not the socket) so failures surface as errors to the caller.
			await api.power(id, action);
			queryClient.invalidateQueries({
				exact: true,
				queryKey: queryKeys.server(id),
			});
		},
		[id, queryClient]
	);

	const reconnect = useCallback(() => setReconnectNonce((n) => n + 1), []);

	const waitForPower = useCallback(
		(action: PowerAction, timeoutMs = POWER_WAIT_TIMEOUT_MS) =>
			new Promise<PowerWaitResult>((resolve) => {
				const waiters = powerWaitersRef.current;
				let timer: ReturnType<typeof setTimeout> | undefined;
				// A restart passes through "running" before it stops, so ignore
				// the state the action started from.
				const initial = powerStateRef.current;
				let left = action !== "restart" || initial !== "running";
				const finish = (result: PowerWaitResult) => {
					clearTimeout(timer);
					waiters.delete(waiter);
					resolve(result);
				};
				function waiter(state: PowerState | null) {
					if (!left) {
						left = state !== "running";
						return;
					}
					const outcome = powerOutcome(action, state);
					if (outcome !== "pending") {
						finish(outcome);
					}
				}
				waiters.add(waiter);
				timer = setTimeout(() => finish("timeout"), timeoutMs);
			}),
		[]
	);

	return useMemo(
		() => ({
			clearConsole,
			connected: status === "open",
			disk,
			echoCommand,
			getConsoleLines,
			install,
			jobs,
			loadConsoleHistory,
			powerState,
			reconnect,
			reconnectAttempt,
			sendCommand,
			sendPower,
			server,
			stats,
			statsHistory,
			status,
			subscribeConsole,
			waitForPower,
		}),
		[
			clearConsole,
			disk,
			echoCommand,
			getConsoleLines,
			install,
			jobs,
			loadConsoleHistory,
			powerState,
			reconnect,
			reconnectAttempt,
			sendCommand,
			sendPower,
			server,
			stats,
			statsHistory,
			status,
			subscribeConsole,
			waitForPower,
		]
	);
}
