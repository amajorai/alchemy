"use client";

import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { cn } from "@alchemy/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Circle, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { api } from "@/lib/api";
import {
	ADDRESS_COPIED_EVENT,
	EMPTY_PROGRESS,
	type GettingStartedProgress,
	gettingStartedSteps,
	loadProgress,
	saveProgress,
	showGettingStarted,
	updateProgress,
} from "@/lib/panel/getting-started";
import { panelKeys } from "@/lib/panel/queries";
import { useServerSocket } from "@/lib/panel/use-server-socket";

import { agentAvailable, usePanel } from "../panel-context";

/** Persisted checklist progress for one server (v4 U8). */
function useProgress(serverId: string) {
	const [progress, setProgress] =
		useState<GettingStartedProgress>(EMPTY_PROGRESS);
	const [loaded, setLoaded] = useState(false);
	useEffect(() => {
		setProgress(loadProgress(serverId));
		setLoaded(true);
	}, [serverId]);
	const patch = useCallback(
		(next: Partial<GettingStartedProgress>) => {
			setProgress((prev) => {
				const merged = updateProgress(prev, next);
				if (merged !== prev) {
					saveProgress(serverId, merged);
				}
				return merged;
			});
		},
		[serverId]
	);
	return { loaded, patch, progress };
}

export function GettingStartedCard() {
	const { server, can } = usePanel();
	const socket = useServerSocket();
	const { loaded, patch, progress } = useProgress(server.id);
	const powerState = socket.powerState ?? server.powerState;
	const playersOnline = socket.stats?.players?.online ?? null;
	const live = agentAvailable(server);
	const active = loaded && !progress.dismissed;

	const backups = useQuery({
		enabled: active && live && can("backups"),
		queryFn: () => api.backups.list(server.id),
		queryKey: panelKeys.backups(server.id),
		staleTime: 60_000,
	});
	const schedules = useQuery({
		enabled: active && can("schedules"),
		queryFn: () => api.schedules.list(server.id),
		queryKey: panelKeys.schedules(server.id),
		staleTime: 60_000,
	});

	useEffect(() => {
		if (powerState === "running") {
			patch({ started: true });
		}
	}, [patch, powerState]);
	useEffect(() => {
		if ((playersOnline ?? 0) > 0) {
			patch({ joined: true });
		}
	}, [patch, playersOnline]);
	useEffect(() => {
		const onCopied = () => patch({ copied: true });
		window.addEventListener(ADDRESS_COPIED_EVENT, onCopied);
		return () => window.removeEventListener(ADDRESS_COPIED_EVENT, onCopied);
	}, [patch]);

	const dismiss = useCallback(() => patch({ dismissed: true }), [patch]);

	const steps = gettingStartedSteps({
		backups: backups.data?.backups.length ?? null,
		playersOnline,
		progress,
		schedules: schedules.data?.schedules.length ?? null,
		server: { powerState, status: server.status },
	});
	if (!(loaded && showGettingStarted(steps, progress))) {
		return null;
	}
	const done = steps.filter((step) => step.done).length;
	return (
		<Card>
			<CardHeader>
				<CardTitle>Getting started</CardTitle>
				<CardDescription>
					{done} of {steps.length} done
				</CardDescription>
				<CardAction>
					<Button
						aria-label="Dismiss getting started"
						onClick={dismiss}
						size="icon-xs"
						variant="ghost"
					>
						<X />
					</Button>
				</CardAction>
			</CardHeader>
			<CardContent>
				<ol className="grid gap-2 sm:grid-cols-2">
					{steps.map((step) => (
						<li className="flex items-start gap-2.5" key={step.id}>
							{step.done ? (
								<CheckCircle2
									aria-hidden
									className="mt-0.5 size-4 shrink-0 text-foreground"
								/>
							) : (
								<Circle
									aria-hidden
									className="mt-0.5 size-4 shrink-0 text-muted-foreground/60"
								/>
							)}
							<div className="min-w-0">
								<p
									className={cn(
										"font-medium text-sm",
										step.done && "text-muted-foreground line-through"
									)}
								>
									{step.label}
									<span className="sr-only">
										{step.done ? " (done)" : " (to do)"}
									</span>
								</p>
								<p className="text-muted-foreground text-xs">
									{step.description}
								</p>
							</div>
						</li>
					))}
				</ol>
			</CardContent>
		</Card>
	);
}
