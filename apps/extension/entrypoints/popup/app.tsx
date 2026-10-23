import type { GameServerDto, PowerAction } from "@alchemy/shared/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";

import {
	ApiRequestError,
	canUse,
	checkoutServer,
	fetchWakerLocations,
	getSessionUser,
	isShared,
	listServers,
	powerServer,
	type SessionUser,
	wakeServer,
	wakesOnConnect,
} from "@/lib/api";
import { gameLabel, isTransitional, serverBadge } from "@/lib/format";
import { requestBadgeRefresh } from "@/lib/messages";
import { type ExtensionSettings, getSettings } from "@/lib/settings";

type QuickAction = PowerAction | "wake";

type ViewState =
	| { kind: "loading" }
	| { kind: "signed-out" }
	| { kind: "error"; message: string }
	| {
			kind: "ready";
			servers: GameServerDto[];
			user: SessionUser;
			/** Undefined when the catalog could not be loaded. */
			wakerLocations: string[] | undefined;
	  };

const BUSY_POLL_MS = 5000;
const IDLE_POLL_MS = 20_000;
const COPIED_RESET_MS = 1500;

const ACTION_LABELS: Record<QuickAction, string> = {
	kill: "Kill",
	restart: "Restart",
	start: "Start",
	stop: "Stop",
	wake: "Wake",
};

function quickActionsFor(server: GameServerDto): QuickAction[] {
	if (!canUse(server, "power")) {
		return [];
	}
	if (server.status === "hibernated") {
		return ["wake"];
	}
	if (server.status !== "active" || !server.agentConnected) {
		return [];
	}
	switch (server.powerState) {
		case "running":
		case "starting":
			return ["restart", "stop"];
		case "stopped":
		case "crashed":
		case null:
			return ["start"];
		default:
			return [];
	}
}

function openTab(url: string) {
	browser.tabs.create({ url });
	window.close();
}

function ActionButton({
	action,
	busy,
	onRun,
}: {
	action: QuickAction;
	busy: boolean;
	onRun: (action: QuickAction) => void;
}) {
	const onClick = useCallback(() => onRun(action), [onRun, action]);
	return (
		<button
			className={`btn btn-sm ${action === "stop" ? "btn-danger" : ""} ${action === "start" || action === "wake" ? "btn-primary" : ""}`}
			disabled={busy}
			onClick={onClick}
			type="button"
		>
			{ACTION_LABELS[action]}
		</button>
	);
}

function CopyButton({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	const onClick = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(text);
			setCopied(true);
			setTimeout(() => setCopied(false), COPIED_RESET_MS);
		} catch {
			setCopied(false);
		}
	}, [text]);
	return (
		<button
			className="address"
			onClick={onClick}
			title="Copy connect address"
			type="button"
		>
			<span className="mono">{text}</span>
			<span className="copy-hint">{copied ? "Copied" : "Copy"}</span>
		</button>
	);
}

function ServerItem({
	onAction,
	server,
	wakerLocations,
	webUrl,
}: {
	onAction: (server: GameServerDto, action: QuickAction) => Promise<void>;
	server: GameServerDto;
	wakerLocations: string[] | undefined;
	webUrl: string;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const badge = serverBadge(server);
	const actions = quickActionsFor(server);

	const run = useCallback(
		async (action: QuickAction) => {
			setBusy(true);
			setError(null);
			try {
				await onAction(server, action);
			} catch (err) {
				setError(err instanceof Error ? err.message : "Action failed");
			} finally {
				setBusy(false);
			}
		},
		[onAction, server]
	);
	const openPanel = useCallback(
		() => openTab(`${webUrl}/servers/${encodeURIComponent(server.id)}`),
		[webUrl, server.id]
	);
	const completePayment = useCallback(async () => {
		setBusy(true);
		setError(null);
		try {
			const { checkoutUrl } = await checkoutServer(server.id);
			openTab(checkoutUrl);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Checkout failed");
			setBusy(false);
		}
	}, [server.id]);
	const shared = isShared(server);
	const canPay =
		server.status === "pending_payment" && canUse(server, "billing");

	return (
		<li className="server">
			<div className="server-head">
				<button
					className="server-name"
					onClick={openPanel}
					title="Open in panel"
					type="button"
				>
					{server.name}
				</button>
				<span className="badges">
					{shared ? (
						<span className="badge badge-gray" title="Shared with you">
							Shared
						</span>
					) : null}
					<span className={`badge badge-${badge.tone}`}>{badge.label}</span>
				</span>
			</div>
			<div className="server-meta">
				{gameLabel(server.gameId)} · {server.location}
			</div>
			{wakesOnConnect(server, wakerLocations) ? (
				<div className="muted small">Wakes when a player joins</div>
			) : null}
			{server.pendingPlanId ? (
				<div className="warning small">Changing plan…</div>
			) : null}
			{server.connectAddress ? (
				<CopyButton text={server.connectAddress} />
			) : (
				<div className="muted small">
					{server.statusMessage ?? "No address yet"}
				</div>
			)}
			{canPay ? (
				<div className="actions">
					<button
						className="btn btn-sm btn-primary"
						disabled={busy}
						onClick={completePayment}
						type="button"
					>
						Complete payment
					</button>
				</div>
			) : null}
			{actions.length > 0 ? (
				<div className="actions">
					{actions.map((action) => (
						<ActionButton
							action={action}
							busy={busy}
							key={action}
							onRun={run}
						/>
					))}
				</div>
			) : null}
			{error ? <div className="error small">{error}</div> : null}
		</li>
	);
}

/** Resolve what the popup should show: signed out, an error, or the server list. */
async function fetchView(): Promise<ViewState> {
	try {
		const user = await getSessionUser();
		if (!user) {
			return { kind: "signed-out" };
		}
		const [servers, wakerLocations] = await Promise.all([
			listServers(),
			// The wake hint is optional: a catalog failure must not hide the list.
			fetchWakerLocations().catch(() => undefined),
		]);
		return { kind: "ready", servers, user, wakerLocations };
	} catch (error) {
		if (error instanceof ApiRequestError && error.status === 401) {
			return { kind: "signed-out" };
		}
		return {
			kind: "error",
			message: error instanceof Error ? error.message : "Unknown error",
		};
	}
}

function App() {
	const [settings, setSettings] = useState<ExtensionSettings | null>(null);
	const [view, setView] = useState<ViewState>({ kind: "loading" });
	const [refreshing, setRefreshing] = useState(false);
	const loadSeq = useRef(0);

	const load = useCallback(async () => {
		loadSeq.current += 1;
		const seq = loadSeq.current;
		setRefreshing(true);
		const nextSettings = await getSettings();
		setSettings(nextSettings);
		const next = await fetchView();
		if (seq === loadSeq.current) {
			setView(next);
			setRefreshing(false);
		}
	}, []);

	useEffect(() => {
		load();
	}, [load]);

	const busy =
		view.kind === "ready" &&
		view.servers.some((server) => isTransitional(server.status));
	useEffect(() => {
		if (view.kind !== "ready") {
			return;
		}
		const timer = setInterval(load, busy ? BUSY_POLL_MS : IDLE_POLL_MS);
		return () => clearInterval(timer);
	}, [view.kind, busy, load]);

	const onAction = useCallback(
		async (server: GameServerDto, action: QuickAction) => {
			if (action === "wake") {
				await wakeServer(server.id);
			} else {
				await powerServer(server.id, action);
			}
			await requestBadgeRefresh();
			await load();
		},
		[load]
	);

	const openOptions = useCallback(() => {
		browser.runtime.openOptionsPage();
	}, []);
	const openDashboard = useCallback(() => {
		if (settings) {
			openTab(`${settings.webUrl}/servers`);
		}
	}, [settings]);
	const openLogin = useCallback(() => {
		if (settings) {
			openTab(`${settings.webUrl}/login`);
		}
	}, [settings]);
	const openDeploy = useCallback(() => {
		if (settings) {
			openTab(`${settings.webUrl}/deploy`);
		}
	}, [settings]);

	return (
		<main className="popup">
			<header className="header">
				<div className="brand">
					<span className="logo">⚗</span>
					<span>Alchemy Game Cloud</span>
				</div>
				<div className="header-actions">
					<button
						className="icon-btn"
						disabled={refreshing}
						onClick={load}
						title="Refresh"
						type="button"
					>
						{refreshing ? "…" : "↻"}
					</button>
					<button
						className="icon-btn"
						onClick={openOptions}
						title="Settings"
						type="button"
					>
						⚙
					</button>
				</div>
			</header>

			{view.kind === "loading" ? (
				<p className="muted center">Loading…</p>
			) : null}

			{view.kind === "signed-out" ? (
				<section className="center stack">
					<p>Sign in to see your game servers.</p>
					<button className="btn btn-primary" onClick={openLogin} type="button">
						Sign in on the web
					</button>
					<p className="muted small">
						After signing in, reopen this popup. Using{" "}
						<span className="mono">{settings?.apiUrl}</span>
					</p>
				</section>
			) : null}

			{view.kind === "error" ? (
				<section className="center stack">
					<p className="error">{view.message}</p>
					<div className="row">
						<button className="btn" onClick={load} type="button">
							Retry
						</button>
						<button className="btn" onClick={openOptions} type="button">
							Settings
						</button>
					</div>
				</section>
			) : null}

			{view.kind === "ready" ? (
				<>
					<div className="subheader">
						<span className="muted small">{view.user.email}</span>
						<button className="link" onClick={openDashboard} type="button">
							Open dashboard
						</button>
					</div>
					{view.servers.length === 0 ? (
						<section className="center stack">
							<p className="muted">No servers yet.</p>
							<button
								className="btn btn-primary"
								onClick={openDeploy}
								type="button"
							>
								Deploy a server
							</button>
						</section>
					) : (
						<ul className="servers">
							{view.servers.map((server) => (
								<ServerItem
									key={server.id}
									onAction={onAction}
									server={server}
									wakerLocations={view.wakerLocations}
									webUrl={settings?.webUrl ?? ""}
								/>
							))}
						</ul>
					)}
				</>
			) : null}
		</main>
	);
}

export default App;
