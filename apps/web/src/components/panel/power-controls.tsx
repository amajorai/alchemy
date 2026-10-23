"use client";

import type { PowerAction } from "@alchemy/shared/api";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@alchemy/ui/components/alert-dialog";
import { Button } from "@alchemy/ui/components/button";
import {
	Loader2,
	Moon,
	Play,
	RotateCw,
	Skull,
	Square,
	Sunrise,
} from "lucide-react";
import { useCallback, useState } from "react";

import { useServerSocket } from "@/lib/panel/use-server-socket";

import { agentAvailable, usePanel } from "./panel-context";
import { usePanelActions } from "./use-panel-actions";

type Confirm = "kill" | "hibernate" | null;

const POWER_BUTTONS: {
	action: PowerAction;
	icon: typeof Play;
	label: string;
	variant: "default" | "outline" | "destructive" | "secondary";
}[] = [
	{ action: "start", icon: Play, label: "Start", variant: "default" },
	{ action: "restart", icon: RotateCw, label: "Restart", variant: "outline" },
	{ action: "stop", icon: Square, label: "Stop", variant: "outline" },
	{ action: "kill", icon: Skull, label: "Kill", variant: "destructive" },
];

function PowerButton({
	action,
	disabled,
	pending,
	onRun,
}: {
	action: (typeof POWER_BUTTONS)[number];
	disabled: boolean;
	pending: boolean;
	onRun: (action: PowerAction) => void;
}) {
	const Icon = action.icon;
	const onClick = useCallback(() => onRun(action.action), [action, onRun]);
	return (
		<Button
			disabled={disabled}
			onClick={onClick}
			size="sm"
			variant={action.variant}
		>
			{pending ? <Loader2 className="animate-spin" /> : <Icon />}
			{action.label}
		</Button>
	);
}

/** Start/Stop/Restart/Kill, Wake and Hibernate for the panel header. */
export function PowerControls() {
	const { server, can } = usePanel();
	const socket = useServerSocket();
	const { power, wake, hibernate, busy, pendingPower } =
		usePanelActions(server);
	const [confirm, setConfirm] = useState<Confirm>(null);

	const powerState = socket.powerState ?? server.powerState;

	const onRun = useCallback(
		(action: PowerAction) => {
			if (action === "kill") {
				setConfirm("kill");
				return;
			}
			power.mutate(action);
		},
		[power]
	);
	const onWake = useCallback(() => wake.mutate(), [wake]);
	const askHibernate = useCallback(() => setConfirm("hibernate"), []);
	const onConfirm = useCallback(() => {
		if (confirm === "kill") {
			power.mutate("kill");
		} else if (confirm === "hibernate") {
			hibernate.mutate();
		}
		setConfirm(null);
	}, [confirm, power, hibernate]);
	const onOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setConfirm(null);
		}
	}, []);

	if (!can("power")) {
		return null;
	}

	if (server.status === "hibernated" || server.status === "suspended") {
		return (
			<Button
				disabled={wake.isPending || server.status === "suspended"}
				onClick={onWake}
				size="sm"
			>
				{wake.isPending ? <Loader2 className="animate-spin" /> : <Sunrise />}
				Wake
			</Button>
		);
	}

	if (server.status !== "active" || !agentAvailable(server)) {
		return null;
	}

	const running = powerState === "running" || powerState === "starting";
	const transitional =
		powerState === "stopping" ||
		powerState === "starting" ||
		powerState === "installing";
	const visible = POWER_BUTTONS.filter((b) => {
		if (b.action === "start") {
			return !running && powerState !== "stopping";
		}
		if (b.action === "kill") {
			return running || transitional;
		}
		return running;
	});

	return (
		<>
			<div className="flex flex-wrap items-center gap-1.5">
				{visible.map((b) => (
					<PowerButton
						action={b}
						disabled={busy}
						key={b.action}
						onRun={onRun}
						pending={pendingPower === b.action}
					/>
				))}
				<Button
					disabled={busy}
					onClick={askHibernate}
					size="sm"
					title="Scale to zero: destroy the VM and keep the volume"
					variant="ghost"
				>
					{hibernate.isPending ? (
						<Loader2 className="animate-spin" />
					) : (
						<Moon />
					)}
					Hibernate
				</Button>
			</div>
			<AlertDialog onOpenChange={onOpenChange} open={confirm !== null}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirm === "kill"
								? "Kill the server process?"
								: "Hibernate this server?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm === "kill"
								? "The game is terminated immediately without saving. Unsaved world progress may be lost and files can be corrupted. Prefer Stop when possible."
								: "The game is stopped gracefully, the VM is destroyed and only the volume and IP are kept. You can wake it any time; it takes 1–2 minutes."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={onConfirm}
							variant={confirm === "kill" ? "destructive" : "default"}
						>
							{confirm === "kill" ? "Kill" : "Hibernate"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
