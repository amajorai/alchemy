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
import {
	createButtonLabel,
	type EditorDraft,
	editorDraftsFromTemplate,
	PartialSaveError,
	remainingDrafts,
	saveSequentially,
	type TemplateOption,
} from "@/lib/panel/schedule-templates";

import { usePanel } from "../panel-context";
import { type EditableStep, newStepKey, StepsBuilder } from "./steps-builder";
import { TemplateSelect, useTemplateOptions } from "./template-picker";
import { TimeZonePicker } from "./time-zone-picker";

const CUSTOM = "custom";

function presetLabel(value: string): string {
	return (
		CRON_PRESETS.find((item) => item.cron === value)?.label ??
		"Custom expression"
	);
}

type Draft = EditorDraft & { steps: EditableStep[] };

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

function DraftTab({
	draft,
	index,
	selected,
	onSelect,
}: {
	draft: Draft;
	index: number;
	selected: boolean;
	onSelect: (index: number) => void;
}) {
	const onClick = useCallback(() => onSelect(index), [index, onSelect]);
	return (
		<Button
			aria-pressed={selected}
			onClick={onClick}
			size="sm"
			type="button"
			variant={selected ? "secondary" : "ghost"}
		>
			{index + 1}. {draft.name.trim() || "Untitled"}
		</Button>
	);
}

/** Switch between the schedules of a multi-schedule template (saved together). */
function DraftSwitcher({
	drafts,
	active,
	onSelect,
}: {
	drafts: readonly Draft[];
	active: number;
	onSelect: (index: number) => void;
}) {
	return (
		<fieldset className="grid gap-1.5">
			<legend className="mb-1.5 text-muted-foreground text-xs">
				This template creates {drafts.length} schedules. Review each one; they
				are saved together.
			</legend>
			<div className="flex flex-wrap gap-1">
				{drafts.map((draft, index) => (
					<DraftTab
						draft={draft}
						index={index}
						// Drafts have no ids; their position is stable while the dialog is open.
						// biome-ignore lint/suspicious/noArrayIndexKey: see above.
						key={index}
						onSelect={onSelect}
						selected={index === active}
					/>
				))}
			</div>
		</fieldset>
	);
}

/** First problem across every draft (prefixed with the name when several). */
function validateDrafts(drafts: readonly Draft[]): string | null {
	for (const draft of drafts) {
		const error = validateDraft(draft);
		if (error) {
			return drafts.length > 1
				? `${draft.name.trim() || "Schedule"}: ${error}`
				: error;
		}
	}
	return null;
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

export interface TemplateSelection {
	drafts: EditorDraft[];
	id: TemplateOption["template"]["id"];
}

/** Editor drafts and id for a picked template option. */
export function templateSelection(option: TemplateOption): TemplateSelection {
	return {
		drafts: editorDraftsFromTemplate(option.drafts, newStepKey),
		id: option.template.id,
	};
}

/**
 * Create / edit dialog for a schedule (F2). `schedule: null` creates; a
 * `template` (v7 P2) prefills one or more schedules that are all saved
 * after one review.
 */
export function ScheduleEditor({
	open,
	schedule,
	onClose,
	template = null,
	remaining,
}: {
	open: boolean;
	schedule: ScheduleDto | null;
	onClose: () => void;
	template?: TemplateSelection | null;
	/** Free schedule slots (templates needing more are disabled). */
	remaining: number;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const nameId = useId();
	const cronId = useId();
	const zoneId = useId();
	const emptyId = useId();
	const enabledId = useId();
	const options = useTemplateOptions(remaining);
	const [templateId, setTemplateId] = useState(template?.id ?? null);
	const [drafts, setDrafts] = useState<Draft[]>(() =>
		template && !schedule ? template.drafts : [draftFrom(schedule)]
	);
	const [active, setActive] = useState(0);
	const draft = drafts[Math.min(active, drafts.length - 1)] ?? drafts[0];
	const [submitted, setSubmitted] = useState(false);
	const error = validateDrafts(drafts);
	const summary = useMemo(() => describeCron(draft.cron), [draft.cron]);
	const preset = presetFor(draft.cron);

	const mergeSaved = useCallback(
		(saved: readonly ScheduleDto[]) =>
			queryClient.setQueryData<{ schedules: ScheduleDto[] }>(
				panelKeys.schedules(server.id),
				(prev) => {
					let list = prev?.schedules ?? [];
					for (const item of saved) {
						list = list.some((s) => s.id === item.id)
							? list.map((s) => (s.id === item.id ? item : s))
							: [...list, item];
					}
					return { schedules: list };
				}
			),
		[queryClient, server.id]
	);
	const mutation = useMutation({
		mutationFn: async () => {
			try {
				return await saveSequentially(
					drafts,
					(item) => {
						const input = {
							cron: item.cron.trim(),
							enabled: item.enabled,
							name: item.name.trim(),
							onlyWhenEmpty: item.onlyWhenEmpty,
							steps: item.steps.map((step): ScheduleStep => step.step),
							timezone: item.timezone,
						};
						return schedule
							? api.schedules.update(server.id, schedule.id, input)
							: api.schedules.create(server.id, input);
					},
					(saved, failed, cause) =>
						saved.length > 0
							? `Saved ${saved.map((s) => `"${s.name}"`).join(", ")}, but "${failed.name.trim()}" failed: ${errorMessage(cause)}`
							: errorMessage(cause)
				);
			} catch (saveError) {
				if (!(saveError instanceof PartialSaveError)) {
					throw saveError;
				}
				const saved: readonly ScheduleDto[] = saveError.saved;
				mergeSaved(saved);
				if (!schedule && saved.length > 0) {
					// Drop what was created, so a retry only creates what is missing.
					setDrafts(remainingDrafts(drafts, saved.length));
					setActive(0);
				}
				throw saved.length > 0 ? saveError : (saveError.cause ?? saveError);
			}
		},
		onError: (mutationError) =>
			toast.error(`Could not save: ${errorMessage(mutationError)}`),
		onSuccess: (saved) => {
			mergeSaved(saved);
			if (schedule) {
				toast.success("Schedule updated");
			} else {
				toast.success(
					saved.length > 1
						? `${saved.length} schedules created`
						: "Schedule created"
				);
			}
			onClose();
		},
	});

	const patch = useCallback(
		(next: Partial<Draft>) =>
			setDrafts((prev) =>
				prev.map((item, index) =>
					index === Math.min(active, prev.length - 1)
						? { ...item, ...next }
						: item
				)
			),
		[active]
	);
	const onTemplate = useCallback((option: TemplateOption) => {
		const selection = templateSelection(option);
		setTemplateId(selection.id);
		setDrafts(selection.drafts);
		setActive(0);
		setSubmitted(false);
	}, []);
	const onBlank = useCallback(() => {
		setTemplateId(null);
		setDrafts([draftFrom(null)]);
		setActive(0);
		setSubmitted(false);
	}, []);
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

					{schedule ? null : (
						<TemplateSelect
							onBlank={onBlank}
							onPick={onTemplate}
							options={options}
							value={templateId}
						/>
					)}

					{drafts.length > 1 ? (
						<DraftSwitcher
							active={active}
							drafts={drafts}
							onSelect={setActive}
						/>
					) : null}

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
						<StepsBuilder
							key={`steps-${active}-${templateId ?? "blank"}`}
							onChange={onSteps}
							steps={draft.steps}
						/>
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
							{schedule ? "Save changes" : createButtonLabel(drafts.length)}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
