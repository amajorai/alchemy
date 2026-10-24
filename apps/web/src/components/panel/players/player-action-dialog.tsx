"use client";

import type { PlayerAction } from "@alchemy/shared/players";
import { Button } from "@alchemy/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@alchemy/ui/components/dialog";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import { Loader2 } from "lucide-react";
import { useCallback, useId, useState } from "react";

import { PLAYER_ACTION_LABELS } from "@/lib/panel/players";

export interface PendingReason {
	action: PlayerAction;
	name: string;
}

/** Reason prompt for kick / ban (F3). */
export function PlayerReasonDialog({
	pending,
	busy,
	onCancel,
	onConfirm,
}: {
	pending: PendingReason | null;
	busy: boolean;
	onCancel: () => void;
	onConfirm: (reason: string) => void;
}) {
	const id = useId();
	const [reason, setReason] = useState("");
	const onOpenChange = useCallback(
		(open: boolean) => {
			if (!(open || busy)) {
				setReason("");
				onCancel();
			}
		},
		[busy, onCancel]
	);
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setReason(event.target.value),
		[]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			onConfirm(reason);
			setReason("");
		},
		[onConfirm, reason]
	);
	const label = pending ? PLAYER_ACTION_LABELS[pending.action] : "";
	return (
		<Dialog onOpenChange={onOpenChange} open={pending !== null}>
			<DialogContent>
				<form className="grid gap-4" onSubmit={onSubmit}>
					<DialogHeader>
						<DialogTitle>
							{label} {pending?.name}?
						</DialogTitle>
						<DialogDescription>
							{pending?.action === "ban"
								? "They are disconnected and can't rejoin until unbanned."
								: "They are disconnected and can rejoin right away."}
						</DialogDescription>
					</DialogHeader>
					<div className="grid gap-1.5">
						<Label htmlFor={id}>Reason (optional)</Label>
						<Input
							autoComplete="off"
							id={id}
							maxLength={200}
							onChange={onChange}
							placeholder="Shown to the player"
							value={reason}
						/>
					</div>
					<DialogFooter>
						<Button
							disabled={busy}
							onClick={onCancel}
							type="button"
							variant="outline"
						>
							Cancel
						</Button>
						<Button disabled={busy} type="submit" variant="destructive">
							{busy ? <Loader2 className="animate-spin" /> : null}
							{label}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
