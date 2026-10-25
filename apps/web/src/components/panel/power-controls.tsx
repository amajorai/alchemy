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
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import {
	Loader2,
	Moon,
	MoreHorizontal,
	Play,
	RotateCw,
	Skull,
	Square,
	Sunrise,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { READY_IN } from "@/lib/copy";
import { canForceKill, visiblePowerActions } from "@/lib/panel/live-state";
import { useServerSocket } from "@/lib/panel/use-server-socket";
import { trialHoursUsedUp } from "@/lib/trial";

import { GetHelp, GetHelpMenuItems } from "./get-help";
import { agentAvailable, usePanel } from "./panel-context";
import { usePanelActions } from "./use-panel-actions";

type Confirm = "kill" | "hibernate" | null;

const POWER_BUTTONS: {
	action: Exclude<PowerAction, "kill">;
	icon: typeof Play;
	label: string;
	variant: "default" | "outline";
}[] = [
	{ action: "start", icon: Play, label: "Start", variant: "default" },
	{ action: "restart", icon: RotateCw, label: "Restart", variant: "outline" },
	{ action: "stop", icon: Square, label: "Stop", variant: "outline" },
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

/** Start or Restart + Stop, an overflow menu (Hibernate, Force kill), and Wake. */
export function PowerControls() {
	const { server, can } = usePanel();
	const socket = useServerSocket();
	const { power, wake, hibernate, busy, pendingPower } =
		usePanelActions(server);
	const [confirm, setConfirm] = useState<Confirm>(null);
	// The dialog keeps the last copy while it animates closed (confirm is null by then).
	const [shown, setShown] = useState<Exclude<Confirm, null>>("hibernate");
	// The menu item that opened the dialog unmounts and the menu trigger is
	// disabled while busy, so focus returns to the group (its first enabled button).
	const groupRef = useRef<HTMLDivElement>(null);
	// After a hibernate started here, Wake takes focus once it appears, unless
	// the user has already moved focus somewhere else.
	const focusWakeRef = useRef<boolean>(false);
	const wakeRef = useCallback((node: HTMLButtonElement | null) => {
		if (!(node && focusWakeRef.current)) {
			return;
		}
		focusWakeRef.current = false;
		const active = document.activeElement;
		if (!active || active === document.body) {
			node.focus();
		}
	}, []);

	const powerState = socket.powerState ?? server.powerState;

	const onRun = useCallback(
		(action: PowerAction) => {
			if (action === "kill") {
				setShown("kill");
				setConfirm("kill");
				return;
			}
			power.mutate(action);
		},
		[power]
	);
	const onWake = useCallback(() => wake.mutate(), [wake]);
	const askHibernate = useCallback(() => {
		setShown("hibernate");
		setConfirm("hibernate");
	}, []);
	const askKill = useCallback(() => {
		setShown("kill");
		setConfirm("kill");
	}, []);
	const onConfirm = useCallback(() => {
		if (confirm === "kill") {
			power.mutate("kill");
		} else if (confirm === "hibernate") {
			focusWakeRef.current = true;
			hibernate.mutate(undefined, {
				onError: () => {
					focusWakeRef.current = false;
				},
			});
		}
		setConfirm(null);
	}, [confirm, power, hibernate]);
	const onOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setConfirm(null);
		}
	}, []);

	if (!can("power")) {
		return <GetHelp />;
	}

	if (server.status === "hibernated" || server.status === "suspended") {
		return (
			<div className="flex flex-wrap items-center gap-1.5">
				<Button
					disabled={
						wake.isPending ||
						server.status === "suspended" ||
						trialHoursUsedUp(server)
					}
					onClick={onWake}
					ref={wakeRef}
					size="sm"
					title={
						trialHoursUsedUp(server)
							? "Free hours used up: upgrade to wake"
							: undefined
					}
				>
					{wake.isPending ? <Loader2 className="animate-spin" /> : <Sunrise />}
					Wake
				</Button>
				<GetHelp />
			</div>
		);
	}

	if (server.status !== "active" || !agentAvailable(server)) {
		return <GetHelp />;
	}

	const visible = POWER_BUTTONS.filter((b) =>
		visiblePowerActions(powerState).includes(b.action)
	);
	const killable = canForceKill(powerState);

	return (
		<>
			<div
				className="flex flex-wrap items-center gap-1.5 outline-none"
				ref={groupRef}
				tabIndex={-1}
			>
				{visible.map((b) => (
					<PowerButton
						action={b}
						disabled={busy}
						key={b.action}
						onRun={onRun}
						pending={pendingPower === b.action}
					/>
				))}
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								aria-label="More power actions"
								disabled={busy}
								size="icon-sm"
								variant="outline"
							/>
						}
					>
						{hibernate.isPending || pendingPower === "kill" ? (
							<Loader2 className="animate-spin" />
						) : (
							<MoreHorizontal />
						)}
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-64">
						<DropdownMenuItem className="items-start" onClick={askHibernate}>
							<Moon className="mt-0.5" />
							<span className="grid gap-0.5">
								<span>Hibernate (scale to zero)</span>
								<span className="text-[11px] text-muted-foreground">
									Saves the world and shuts down. Files and address are kept.
									Wake it any time.
								</span>
							</span>
						</DropdownMenuItem>
						{killable ? (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem onClick={askKill} variant="destructive">
									<Skull /> Force kill
								</DropdownMenuItem>
							</>
						) : null}
						<DropdownMenuSeparator />
						<GetHelpMenuItems />
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			<AlertDialog onOpenChange={onOpenChange} open={confirm !== null}>
				<AlertDialogContent finalFocus={groupRef}>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{shown === "kill"
								? "Kill the server process?"
								: "Hibernate this server?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{shown === "kill"
								? "The game is terminated immediately without saving. Unsaved world progress may be lost and files can be corrupted. Prefer Stop when possible."
								: `The game is stopped gracefully and the server shuts down. Your files and address are kept, and you can wake it any time in ${READY_IN}.`}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={onConfirm}
							variant={shown === "kill" ? "destructive" : "default"}
						>
							{shown === "kill" ? "Force kill" : "Hibernate"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
