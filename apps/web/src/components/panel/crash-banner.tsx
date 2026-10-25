"use client";

import {
	Alert,
	AlertAction,
	AlertDescription,
	AlertTitle,
} from "@alchemy/ui/components/alert";
import { Button } from "@alchemy/ui/components/button";
import { Bot, ServerCrash, X } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
	addDismissed,
	assistantAvailable,
	crashBannerView,
	explainCrashHref,
	loadDismissedCrashes,
	saveDismissedCrashes,
} from "@/lib/panel/crashes";
import { useServerSocket } from "@/lib/panel/use-server-socket";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "./panel-context";

/** Re-render cadence of the "2 minutes ago" text and the banner window. */
const CLOCK_TICK_MS = 30_000;

/** Current time, refreshed every `intervalMs` (client only). */
export function useNow(intervalMs: number = CLOCK_TICK_MS): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
		return () => window.clearInterval(timer);
	}, [intervalMs]);
	return now;
}

/**
 * v7 P1: "Crashed 2 minutes ago: Out of memory" on the Overview and Console
 * tabs, from `GameServerDto.lastCrash`, while the server is crashed or for
 * CRASH_BANNER_WINDOW_MS after the last crash. Dismissed per incident.
 */
export function CrashBanner() {
	const { server, game, basePath, can } = usePanel();
	const socket = useServerSocket();
	const features = useFeatures();
	const now = useNow();
	const [dismissed, setDismissed] = useState<string[]>([]);
	// Server whose stored dismissals are loaded. Nothing renders until it
	// matches, so a dismissed banner never flashes on mount (hydration-safe).
	const [loadedFor, setLoadedFor] = useState<string | null>(null);
	useEffect(() => {
		setDismissed(loadDismissedCrashes(server.id));
		setLoadedFor(server.id);
	}, [server.id]);
	const dismissedSet = useMemo(() => new Set(dismissed), [dismissed]);
	const view = crashBannerView({
		basePath,
		dismissed: dismissedSet,
		gameId: game.id,
		lastCrash: server.lastCrash,
		now,
		powerState: socket.powerState ?? server.powerState,
	});
	const dismissKey = view?.dismissKey;
	const dismiss = useCallback(() => {
		if (!dismissKey) {
			return;
		}
		setDismissed((prev) => {
			const next = addDismissed(prev, dismissKey);
			saveDismissedCrashes(server.id, next);
			return next;
		});
	}, [dismissKey, server.id]);

	if (!(view && loadedFor === server.id && can("console.read"))) {
		return null;
	}
	const action =
		view.action && can(view.action.permission) ? view.action : null;
	return (
		<Alert role="status" variant="destructive">
			<ServerCrash />
			<AlertTitle>
				{/* The relative time ticks; keep it out of the live region. */}
				<span aria-hidden="true">{view.title}</span>
				<span className="sr-only">{view.srTitle}</span>
			</AlertTitle>
			<AlertDescription className="flex flex-wrap items-center gap-2 pt-1">
				{action ? (
					<Button
						nativeButton={false}
						render={<Link href={action.href as Route} />}
						size="xs"
						variant="outline"
					>
						{action.label}
					</Button>
				) : null}
				<Button
					nativeButton={false}
					render={<Link href={view.detailsHref as Route} />}
					size="xs"
					variant="ghost"
				>
					View details
				</Button>
				{assistantAvailable(features) ? (
					<Button
						nativeButton={false}
						render={
							<Link
								href={explainCrashHref(basePath, view.incidentId) as Route}
							/>
						}
						size="xs"
						variant="ghost"
					>
						<Bot /> Explain with assistant
					</Button>
				) : null}
			</AlertDescription>
			<AlertAction>
				<Button
					aria-label="Dismiss crash notice"
					onClick={dismiss}
					size="icon-xs"
					variant="ghost"
				>
					<X />
				</Button>
			</AlertAction>
		</Alert>
	);
}
