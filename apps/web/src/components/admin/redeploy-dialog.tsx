"use client";

import type { FleetRolloutDto } from "@alchemy/shared/fleet";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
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
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Eye, Loader2, Rocket } from "lucide-react";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import {
	buildRedeployInput,
	DEFAULT_REDEPLOY_FORM,
	type RedeployForm,
	shortBuildId,
} from "@/lib/admin";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/query-keys";

function NumberField({
	label,
	hint,
	value,
	field,
	onChange,
}: {
	label: string;
	hint: string;
	value: string;
	field: keyof Omit<RedeployForm, "outdatedOnly">;
	onChange: (
		field: keyof Omit<RedeployForm, "outdatedOnly">,
		value: string
	) => void;
}) {
	const id = useId();
	const onInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onChange(field, event.target.value),
		[field, onChange]
	);
	return (
		<div className="grid gap-1.5">
			<Label htmlFor={id}>{label}</Label>
			<Input
				aria-describedby={`${id}-hint`}
				id={id}
				inputMode="numeric"
				onChange={onInput}
				type="number"
				value={value}
			/>
			<p className="text-muted-foreground text-xs" id={`${id}-hint`}>
				{hint}
			</p>
		</div>
	);
}

function BatchPreview({ plan }: { plan: FleetRolloutDto }) {
	if (plan.total === 0) {
		return (
			<p className="rounded-lg border border-dashed p-3 text-muted-foreground text-sm">
				No running servers match. Nothing would be redeployed.
			</p>
		);
	}
	return (
		<div className="grid gap-2 rounded-lg border p-3">
			<p className="text-sm">
				{plan.total} server{plan.total === 1 ? "" : "s"} in{" "}
				{plan.batches.length} batch{plan.batches.length === 1 ? "" : "es"} to
				build{" "}
				<code className="font-mono">{shortBuildId(plan.targetBuildId)}</code>
			</p>
			<ol className="flex flex-wrap gap-1.5">
				{plan.batches.map((batch) => (
					<li
						className="rounded-md border px-2 py-1 font-mono text-[11px]"
						key={batch.index}
					>
						{batch.index === 0 && plan.input.canaryPercent > 0
							? "canary"
							: `#${batch.index}`}{" "}
						· {batch.servers}
					</li>
				))}
			</ol>
		</div>
	);
}

/** Staged redeploy of the fleet with a dry-run preview first (v4 F4). */
export function RedeployDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const outdatedId = useId();
	const [form, setForm] = useState<RedeployForm>(DEFAULT_REDEPLOY_FORM);
	const [preview, setPreview] = useState<FleetRolloutDto | null>(null);
	const [error, setError] = useState<string | null>(null);
	const dryRun = useMutation({
		mutationFn: api.admin.redeploy,
		onError: (cause) => setError(errorMessage(cause)),
		onSuccess: (plan) => {
			setPreview(plan);
			setError(null);
		},
	});
	const start = useMutation({
		mutationFn: api.admin.redeploy,
		onError: (cause) => setError(errorMessage(cause)),
		onSuccess: (rollout) => {
			toast.success(`Rollout started: ${rollout.total} servers`);
			queryClient.invalidateQueries({ queryKey: queryKeys.adminFleet });
			setPreview(null);
			onOpenChange(false);
		},
	});
	const onField = useCallback(
		(field: keyof Omit<RedeployForm, "outdatedOnly">, value: string) => {
			setForm((prev) => ({ ...prev, [field]: value }));
			setPreview(null);
		},
		[]
	);
	const onOutdated = useCallback((checked: boolean) => {
		setForm((prev) => ({ ...prev, outdatedOnly: checked }));
		setPreview(null);
	}, []);
	const submit = useCallback(
		(isDryRun: boolean) => {
			const result = buildRedeployInput(form, isDryRun);
			if (!result.ok) {
				setError(result.message);
				return;
			}
			(isDryRun ? dryRun : start).mutate(result.input);
		},
		[dryRun, form, start]
	);
	const onPreview = useCallback(() => submit(true), [submit]);
	const onStart = useCallback(() => submit(false), [submit]);
	const onCancel = useCallback(() => onOpenChange(false), [onOpenChange]);
	const busy = dryRun.isPending || start.isPending;
	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			<DialogContent className="sm:max-w-xl">
				<DialogHeader>
					<DialogTitle>Redeploy fleet</DialogTitle>
					<DialogDescription>
						Replaces running servers' VMs batch by batch so their agents run the
						current build. Hibernated servers update on their next wake.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-4 sm:grid-cols-2">
					<NumberField
						field="canaryPercent"
						hint="First batch, at least one server"
						label="Canary %"
						onChange={onField}
						value={form.canaryPercent}
					/>
					<NumberField
						field="batchSize"
						hint="Servers per later batch"
						label="Batch size"
						onChange={onField}
						value={form.batchSize}
					/>
					<NumberField
						field="batchIntervalSeconds"
						hint="Wait between batches"
						label="Interval (s)"
						onChange={onField}
						value={form.batchIntervalSeconds}
					/>
					<NumberField
						field="maxFailurePercent"
						hint="Halt when a batch fails more"
						label="Max failures %"
						onChange={onField}
						value={form.maxFailurePercent}
					/>
				</div>
				<div className="flex items-center gap-2">
					<Checkbox
						checked={form.outdatedOnly}
						id={outdatedId}
						onCheckedChange={onOutdated}
					/>
					<Label className="font-normal" htmlFor={outdatedId}>
						Only servers with an outdated agent
					</Label>
				</div>
				{preview ? <BatchPreview plan={preview} /> : null}
				{error ? (
					<p className="text-destructive text-sm" role="alert">
						{error}
					</p>
				) : null}
				<DialogFooter>
					<Button disabled={busy} onClick={onCancel} variant="ghost">
						Cancel
					</Button>
					<Button disabled={busy} onClick={onPreview} variant="outline">
						{dryRun.isPending ? <Loader2 className="animate-spin" /> : <Eye />}
						Preview
					</Button>
					<Button
						disabled={busy || !preview || preview.total === 0}
						onClick={onStart}
					>
						{start.isPending ? (
							<Loader2 className="animate-spin" />
						) : (
							<Rocket />
						)}
						Start rollout
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
