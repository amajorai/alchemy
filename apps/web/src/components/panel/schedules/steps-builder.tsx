"use client";

import {
	MAX_BACKUP_KEEP_LAST,
	MAX_SCHEDULE_STEPS,
	MAX_WAIT_SECONDS,
	MIN_BACKUP_KEEP_LAST,
	SCHEDULE_STEP_PERMISSIONS,
	type SchedulePowerAction,
	type ScheduleStep,
	type ScheduleStepType,
} from "@alchemy/shared/schedules";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@alchemy/ui/components/dropdown-menu";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { ArrowDown, ArrowUp, ChevronDown, Plus, X } from "lucide-react";
import { useCallback, useId } from "react";

import {
	defaultStep,
	keepLastError,
	moveItem,
	parseKeepLast,
	STEP_TYPES,
	stepError,
} from "@/lib/panel/schedule-steps";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "../panel-context";

export interface EditableStep {
	/** Stable React key (not sent to the API). */
	key: string;
	step: ScheduleStep;
}

let keyCounter = 0;
export function newStepKey(): string {
	keyCounter += 1;
	return `step-${keyCounter}`;
}

const POWER_LABELS: Record<SchedulePowerAction, string> = {
	restart: "Restart",
	start: "Start",
	stop: "Stop",
};

function powerLabel(value: SchedulePowerAction): string {
	return POWER_LABELS[value] ?? value;
}

function StepFields({
	step,
	onChange,
}: {
	step: ScheduleStep;
	onChange: (step: ScheduleStep) => void;
}) {
	const id = useId();
	const onPower = useCallback(
		(value: string | null) => {
			if (value === "start" || value === "stop" || value === "restart") {
				onChange({ action: value, type: "power" });
			}
		},
		[onChange]
	);
	const onText = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => {
			const { value } = event.target;
			if (step.type === "command") {
				onChange({ command: value, type: "command" });
			} else if (step.type === "backup") {
				// Keep the rotation setting while the name changes.
				onChange({ ...step, nameTemplate: value });
			} else if (step.type === "wait") {
				onChange({ seconds: Number(value), type: "wait" });
			}
		},
		[onChange, step]
	);
	const onKeepLast = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => {
			if (step.type !== "backup") {
				return;
			}
			const { keepLast: _previous, ...rest } = step;
			const keepLast = parseKeepLast(event.target.value);
			onChange(keepLast === undefined ? rest : { ...rest, keepLast });
		},
		[onChange, step]
	);
	const onOffsite = useCallback(
		(checked: boolean) => {
			if (step.type !== "backup") {
				return;
			}
			const { offsite: _previous, ...rest } = step;
			onChange(checked ? { ...rest, offsite: true } : rest);
		},
		[onChange, step]
	);
	const { offsiteBackups } = useFeatures();
	const error = stepError(step);

	switch (step.type) {
		case "power":
			return (
				<div className="grid gap-1.5">
					<Label htmlFor={id}>Action</Label>
					<Select onValueChange={onPower} value={step.action}>
						<SelectTrigger className="w-40" id={id}>
							<SelectValue>{powerLabel}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{(["start", "stop", "restart"] as const).map((action) => (
								<SelectItem key={action} value={action}>
									{POWER_LABELS[action]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			);
		case "command":
			return (
				<div className="grid gap-1.5">
					<Label htmlFor={id}>Console command</Label>
					<Input
						aria-invalid={Boolean(error)}
						autoComplete="off"
						className="font-mono"
						id={id}
						maxLength={4096}
						onChange={onText}
						placeholder="say Restarting in 5 minutes"
						spellCheck={false}
						value={step.command}
					/>
					{error ? <p className="text-destructive text-xs">{error}</p> : null}
				</div>
			);
		case "backup": {
			const keepError = keepLastError(step.keepLast);
			const nameError = step.nameTemplate.trim() ? null : error;
			return (
				<div className="grid gap-3 sm:grid-cols-[1fr_auto]">
					<div className="grid gap-1.5">
						<Label htmlFor={id}>Backup name</Label>
						<Input
							aria-invalid={Boolean(nameError)}
							id={id}
							maxLength={100}
							onChange={onText}
							value={step.nameTemplate}
						/>
						<p className="text-muted-foreground text-xs">
							Tokens: <code>{"{date}"}</code> <code>{"{time}"}</code>{" "}
							<code>{"{server}"}</code> <code>{"{schedule}"}</code>
						</p>
					</div>
					<div className="grid content-start gap-1.5">
						<Label htmlFor={`${id}-keep`}>Keep last</Label>
						<Input
							aria-describedby={`${id}-keep-hint`}
							aria-invalid={Boolean(keepError)}
							className="w-28"
							id={`${id}-keep`}
							inputMode="numeric"
							max={MAX_BACKUP_KEEP_LAST}
							min={MIN_BACKUP_KEEP_LAST}
							onChange={onKeepLast}
							placeholder="All"
							type="number"
							value={step.keepLast ?? ""}
						/>
						<p
							className={
								keepError
									? "max-w-56 text-destructive text-xs"
									: "max-w-56 text-muted-foreground text-xs"
							}
							id={`${id}-keep-hint`}
						>
							{keepError ??
								"Older backups from this schedule are deleted. Empty keeps all."}
						</p>
					</div>
					{offsiteBackups || step.offsite ? (
						<div className="flex items-start gap-2 sm:col-span-2">
							<Checkbox
								checked={step.offsite ?? false}
								id={`${id}-offsite`}
								onCheckedChange={onOffsite}
							/>
							<Label className="grid gap-0.5" htmlFor={`${id}-offsite`}>
								<span>Also copy offsite</span>
								<span className="font-normal text-muted-foreground text-xs">
									Uses an offsite slot; with Keep last, older offsite copies
									from this schedule rotate too.
								</span>
							</Label>
						</div>
					) : null}
				</div>
			);
		}
		case "wait":
			return (
				<div className="grid gap-1.5">
					<Label htmlFor={id}>Seconds</Label>
					<Input
						aria-invalid={Boolean(error)}
						className="w-32"
						id={id}
						inputMode="numeric"
						max={MAX_WAIT_SECONDS}
						min={1}
						onChange={onText}
						type="number"
						value={Number.isFinite(step.seconds) ? step.seconds : ""}
					/>
					{error ? <p className="text-destructive text-xs">{error}</p> : null}
				</div>
			);
		case "hibernate":
			return (
				<p className="text-muted-foreground text-xs">
					Stops the game, destroys the VM and keeps the volume. Waits until the
					server is hibernated.
				</p>
			);
		case "wake":
			return (
				<p className="text-muted-foreground text-xs">
					Recreates the VM from its volume and waits for the agent to connect.
				</p>
			);
		default:
			return null;
	}
}

function StepRow({
	item,
	index,
	count,
	onChange,
	onMove,
	onRemove,
}: {
	item: EditableStep;
	index: number;
	count: number;
	onChange: (key: string, step: ScheduleStep) => void;
	onMove: (index: number, delta: number) => void;
	onRemove: (key: string) => void;
}) {
	const change = useCallback(
		(step: ScheduleStep) => onChange(item.key, step),
		[item.key, onChange]
	);
	const up = useCallback(() => onMove(index, -1), [index, onMove]);
	const down = useCallback(() => onMove(index, 1), [index, onMove]);
	const remove = useCallback(() => onRemove(item.key), [item.key, onRemove]);
	const meta = STEP_TYPES.find((t) => t.type === item.step.type);
	return (
		<li className="flex gap-3 rounded-lg border p-3">
			<span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border font-mono text-[10px] text-muted-foreground">
				{index + 1}
			</span>
			<div className="grid min-w-0 flex-1 gap-2">
				<p className="font-medium text-sm">{meta?.label ?? item.step.type}</p>
				<StepFields onChange={change} step={item.step} />
			</div>
			<div className="flex shrink-0 flex-col gap-0.5">
				<Button
					aria-label={`Move step ${index + 1} up`}
					disabled={index === 0}
					onClick={up}
					size="icon-xs"
					type="button"
					variant="ghost"
				>
					<ArrowUp />
				</Button>
				<Button
					aria-label={`Move step ${index + 1} down`}
					disabled={index === count - 1}
					onClick={down}
					size="icon-xs"
					type="button"
					variant="ghost"
				>
					<ArrowDown />
				</Button>
				<Button
					aria-label={`Remove step ${index + 1}`}
					disabled={count === 1}
					onClick={remove}
					size="icon-xs"
					type="button"
					variant="ghost"
				>
					<X />
				</Button>
			</div>
		</li>
	);
}

function AddStepItem({
	type,
	label,
	description,
	onAdd,
}: {
	type: ScheduleStepType;
	label: string;
	description: string;
	onAdd: (type: ScheduleStepType) => void;
}) {
	const onClick = useCallback(() => onAdd(type), [onAdd, type]);
	return (
		<DropdownMenuItem className="flex-col items-start gap-0" onClick={onClick}>
			<span>{label}</span>
			<span className="text-[11px] text-muted-foreground">{description}</span>
		</DropdownMenuItem>
	);
}

/** Ordered list of schedule steps with add / remove / reorder. */
export function StepsBuilder({
	steps,
	onChange,
}: {
	steps: EditableStep[];
	onChange: (steps: EditableStep[]) => void;
}) {
	const onStepChange = useCallback(
		(key: string, step: ScheduleStep) =>
			onChange(steps.map((s) => (s.key === key ? { key, step } : s))),
		[onChange, steps]
	);
	const onMove = useCallback(
		(index: number, delta: number) => onChange(moveItem(steps, index, delta)),
		[onChange, steps]
	);
	const onRemove = useCallback(
		(key: string) => onChange(steps.filter((s) => s.key !== key)),
		[onChange, steps]
	);
	const onAdd = useCallback(
		(type: ScheduleStepType) =>
			onChange([...steps, { key: newStepKey(), step: defaultStep(type) }]),
		[onChange, steps]
	);
	const { can } = usePanel();
	// The API rejects steps the caller could not run by hand; hide them here.
	const addable = STEP_TYPES.filter((item) => {
		const permission = SCHEDULE_STEP_PERMISSIONS[item.type];
		return permission === null || can(permission);
	});
	const full = steps.length >= MAX_SCHEDULE_STEPS;
	return (
		<div className="grid gap-2">
			<ol aria-label="Steps" className="grid gap-2">
				{steps.map((item, index) => (
					<StepRow
						count={steps.length}
						index={index}
						item={item}
						key={item.key}
						onChange={onStepChange}
						onMove={onMove}
						onRemove={onRemove}
					/>
				))}
			</ol>
			<DropdownMenu>
				<DropdownMenuTrigger
					disabled={full || addable.length === 0}
					render={
						<Button
							className="w-fit"
							size="sm"
							type="button"
							variant="outline"
						/>
					}
				>
					<Plus /> Add step <ChevronDown />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="w-64">
					{addable.map((item) => (
						<AddStepItem
							description={item.description}
							key={item.type}
							label={item.label}
							onAdd={onAdd}
							type={item.type}
						/>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			{full ? (
				<p className="text-muted-foreground text-xs">
					Up to {MAX_SCHEDULE_STEPS} steps per schedule.
				</p>
			) : null}
		</div>
	);
}
