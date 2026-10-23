"use client";

import {
	isCronSyntax,
	type ScheduleDto,
	type ScheduleStep,
} from "@alchemy/shared/schedules";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Switch } from "@alchemy/ui/components/switch";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
	browserTimeZone,
	CRON_PRESETS,
	describeCron,
	presetFor,
} from "@/lib/panel/cron";
import { panelKeys } from "@/lib/panel/queries";
import { defaultStep, stepError } from "@/lib/panel/schedule-steps";

import { usePanel } from "../panel-context";
import { type EditableStep, newStepKey, StepsBuilder } from "./steps-builder";
import { TimeZonePicker } from "./time-zone-picker";

const CUSTOM = "custom";

function presetLabel(value: string): string {
	return (
		CRON_PRESETS.find((item) => item.cron === value)?.label ??
		"Custom expression"
	);
}

interface Draft {
	cron: string;
	enabled: boolean;
	name: string;
	onlyWhenEmpty: boolean;
	steps: EditableStep[];
	timezone: string;
}

function draftFrom(schedule: ScheduleDto | null): Draft {
	if (schedule) {
		return {
			cron: schedule.cron,
			enabled: schedule.enabled,
			name: schedule.name,
			onlyWhenEmpty: schedule.onlyWhenEmpty,
			steps: schedule.steps.map((step) => ({ key: newStepKey(), step })),
			timezone: schedule.timezone,
		};
	}
	return {
		cron: "0 4 * * *",
		enabled: true,
		name: "Nightly restart",
		onlyWhenEmpty: false,
		steps: [
			{ key: newStepKey(), step: defaultStep("command") },
			{ key: newStepKey(), step: { seconds: 60, type: "wait" } },
			{ key: newStepKey(), step: defaultStep("power") },
		],
		timezone: browserTimeZone(),
	};
}

function validateDraft(draft: Draft): string | null {
	const name = draft.name.trim();
	if (name.length < 1 || name.length > 64) {
		return "Give the schedule a name (up to 64 characters)";
	}
	if (!isCronSyntax(draft.cron)) {
		return "The cron expression needs 5 fields: minute hour day month weekday";
	}
	if (draft.steps.length === 0) {
		return "Add at least one step";
	}
	for (const [index, item] of draft.steps.entries()) {
		const error = stepError(item.step);
		if (error) {
			return `Step ${index + 1}: ${error}`;
		}
	}
	return null;
}

/** Create / edit dialog for a schedule (F2). `schedule: null` creates. */
export function ScheduleEditor({
	open,
	schedule,
	onClose,
}: {
	open: boolean;
	schedule: ScheduleDto | null;
	onClose: () => void;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const nameId = useId();
	const cronId = useId();
	const zoneId = useId();
	const emptyId = useId();
	const enabledId = useId();
	const [draft, setDraft] = useState<Draft>(() => draftFrom(schedule));
	const [submitted, setSubmitted] = useState(false);
	const error = validateDraft(draft);
	const summary = useMemo(() => describeCron(draft.cron), [draft.cron]);
	const preset = presetFor(draft.cron);

	const mutation = useMutation({
		mutationFn: () => {
			const input = {
				cron: draft.cron.trim(),
				enabled: draft.enabled,
				name: draft.name.trim(),
				onlyWhenEmpty: draft.onlyWhenEmpty,
				steps: draft.steps.map((item): ScheduleStep => item.step),
				timezone: draft.timezone,
			};
			return schedule
				? api.schedules.update(server.id, schedule.id, input)
				: api.schedules.create(server.id, input);
		},
		onError: (mutationError) =>
			toast.error(`Could not save: ${errorMessage(mutationError)}`),
		onSuccess: (saved) => {
			queryClient.setQueryData<{ schedules: ScheduleDto[] }>(
				panelKeys.schedules(server.id),
				(prev) => {
					const list = prev?.schedules ?? [];
					const exists = list.some((s) => s.id === saved.id);
					return {
						schedules: exists
							? list.map((s) => (s.id === saved.id ? saved : s))
							: [...list, saved],
					};
				}
			);
			toast.success(schedule ? "Schedule updated" : "Schedule created");
			onClose();
		},
	});

	const patch = useCallback(
		(next: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...next })),
		[]
	);
	const onName = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			patch({ name: event.target.value }),
		[patch]
	);
	const onCron = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			patch({ cron: event.target.value }),
		[patch]
	);
	const onPreset = useCallback(
		(value: string | null) => {
			if (value && value !== CUSTOM) {
				patch({ cron: value });
			}
		},
		[patch]
	);
	const onZone = useCallback(
		(timezone: string) => patch({ timezone }),
		[patch]
	);
	const onEmpty = useCallback(
		(checked: boolean) => patch({ onlyWhenEmpty: checked }),
		[patch]
	);
	const onEnabled = useCallback(
		(checked: boolean) => patch({ enabled: checked }),
		[patch]
	);
	const onSteps = useCallback(
		(steps: EditableStep[]) => patch({ steps }),
		[patch]
	);
	const onOpenChange = useCallback(
		(next: boolean) => {
			if (!(next || mutation.isPending)) {
				onClose();
			}
		},
		[mutation.isPending, onClose]
	);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			setSubmitted(true);
			if (!(error || mutation.isPending)) {
				mutation.mutate();
			}
		},
		[error, mutation]
	);
	const cronValid = isCronSyntax(draft.cron);

	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			<DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
				<form className="grid gap-5" onSubmit={onSubmit}>
					<DialogHeader>
						<DialogTitle>
							{schedule ? "Edit schedule" : "New schedule"}
						</DialogTitle>
						<DialogDescription>
							Runs its steps in order on a cron schedule. If a step fails, the
							rest are skipped.
						</DialogDescription>
					</DialogHeader>

					<div className="grid gap-4 sm:grid-cols-2">
						<div className="grid gap-1.5 sm:col-span-2">
							<Label htmlFor={nameId}>Name</Label>
							<Input
								id={nameId}
								maxLength={64}
								onChange={onName}
								value={draft.name}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label>When</Label>
							<Select
								onValueChange={onPreset}
								value={preset ? preset.cron : CUSTOM}
							>
								<SelectTrigger className="w-full">
									<SelectValue>{presetLabel}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{CRON_PRESETS.map((item) => (
										<SelectItem key={item.cron} value={item.cron}>
											{item.label}
										</SelectItem>
									))}
									<SelectItem value={CUSTOM}>Custom expression</SelectItem>
								</SelectContent>
							</Select>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor={cronId}>Cron expression</Label>
							<Input
								aria-describedby={`${cronId}-hint`}
								aria-invalid={!cronValid}
								autoComplete="off"
								className="font-mono"
								id={cronId}
								maxLength={120}
								onChange={onCron}
								placeholder="0 4 * * *"
								spellCheck={false}
								value={draft.cron}
							/>
							<p
								className={
									cronValid
										? "text-muted-foreground text-xs"
										: "text-destructive text-xs"
								}
								id={`${cronId}-hint`}
							>
								{cronValid
									? (summary ?? "Custom schedule")
									: "minute hour day-of-month month day-of-week"}
							</p>
						</div>
						<div className="grid gap-1.5 sm:col-span-2">
							<Label htmlFor={zoneId}>Time zone</Label>
							<TimeZonePicker
								id={zoneId}
								onChange={onZone}
								value={draft.timezone}
							/>
						</div>
						<div className="flex items-start gap-2">
							<Checkbox
								checked={draft.onlyWhenEmpty}
								id={emptyId}
								onCheckedChange={onEmpty}
							/>
							<Label className="grid gap-0.5" htmlFor={emptyId}>
								<span>Only when no players are online</span>
								<span className="font-normal text-muted-foreground text-xs">
									Skips the run if anyone is playing.
								</span>
							</Label>
						</div>
						<div className="flex items-center gap-2">
							<Switch
								checked={draft.enabled}
								id={enabledId}
								onCheckedChange={onEnabled}
							/>
							<Label htmlFor={enabledId}>Enabled</Label>
						</div>
					</div>

					<div className="grid gap-2">
						<p className="font-medium text-sm">Steps</p>
						<StepsBuilder onChange={onSteps} steps={draft.steps} />
					</div>

					{submitted && error ? (
						<p className="text-destructive text-xs" role="alert">
							{error}
						</p>
					) : null}

					<DialogFooter>
						<Button
							disabled={mutation.isPending}
							onClick={onClose}
							type="button"
							variant="outline"
						>
							Cancel
						</Button>
						<Button disabled={mutation.isPending} type="submit">
							{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
							{schedule ? "Save changes" : "Create schedule"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
