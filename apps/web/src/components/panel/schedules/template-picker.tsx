"use client";

import type { ScheduleTemplateId } from "@alchemy/shared/schedule-templates";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { LayoutTemplate } from "lucide-react";
import { useCallback, useId, useMemo } from "react";

import { browserTimeZone } from "@/lib/panel/cron";
import {
	type TemplateOption,
	templateContext,
	templateOptions,
} from "@/lib/panel/schedule-templates";
import { useFeatures } from "@/lib/use-billing";

import { usePanel } from "../panel-context";

/** Templates for this server and caller (`remaining` = free schedule slots). */
export function useTemplateOptions(remaining: number): TemplateOption[] {
	const { server, plan, can } = usePanel();
	const features = useFeatures();
	return useMemo(
		() =>
			templateOptions(
				templateContext({
					gameId: server.gameId,
					offsiteBackups: features.offsiteBackups,
					planBackupSlots: plan.backupSlots,
					timezone: browserTimeZone(),
					trial: Boolean(server.trial),
				}),
				can,
				remaining
			),
		[
			can,
			features.offsiteBackups,
			plan.backupSlots,
			remaining,
			server.gameId,
			server.trial,
		]
	);
}

function TemplateButton({
	option,
	onPick,
}: {
	option: TemplateOption;
	onPick: (option: TemplateOption) => void;
}) {
	const reasonId = useId();
	const onClick = useCallback(() => onPick(option), [onPick, option]);
	const disabled = option.disabledReason !== null;
	const count = option.drafts.length;
	return (
		<li>
			<button
				aria-describedby={reasonId}
				className="flex h-full w-full flex-col gap-1 rounded-xl border px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.05] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
				disabled={disabled}
				onClick={onClick}
				type="button"
			>
				<span className="font-medium text-sm">{option.template.label}</span>
				<span className="text-muted-foreground text-xs" id={reasonId}>
					{option.disabledReason ?? option.template.description}
					{!disabled && count > 1 ? ` Creates ${count} schedules.` : ""}
				</span>
			</button>
		</li>
	);
}

/** Template cards of the schedules empty state. */
export function TemplateList({
	options,
	onPick,
}: {
	options: TemplateOption[];
	onPick: (option: TemplateOption) => void;
}) {
	const headingId = useId();
	if (options.length === 0) {
		return null;
	}
	return (
		<section aria-labelledby={headingId} className="grid w-full gap-2">
			<h3
				className="flex items-center gap-1.5 font-medium text-sm"
				id={headingId}
			>
				<LayoutTemplate className="size-4 text-muted-foreground" /> Start from a
				template
			</h3>
			<ul className="grid gap-2 sm:grid-cols-2">
				{options.map((option) => (
					<TemplateButton
						key={option.template.id}
						onPick={onPick}
						option={option}
					/>
				))}
			</ul>
		</section>
	);
}

const BLANK = "blank";

/** "Start from a template" select of the New schedule dialog. */
export function TemplateSelect({
	options,
	value,
	onPick,
	onBlank,
}: {
	options: TemplateOption[];
	value: ScheduleTemplateId | null;
	onPick: (option: TemplateOption) => void;
	onBlank: () => void;
}) {
	const id = useId();
	const labelFor = useCallback(
		(selected: unknown) =>
			options.find((option) => option.template.id === selected)?.template
				.label ?? "Blank schedule",
		[options]
	);
	const onValueChange = useCallback(
		(next: unknown) => {
			if (next === BLANK) {
				onBlank();
				return;
			}
			const option = options.find((item) => item.template.id === next);
			if (option && option.disabledReason === null) {
				onPick(option);
			}
		},
		[onBlank, onPick, options]
	);
	if (options.length === 0) {
		return null;
	}
	return (
		<div className="grid gap-1.5">
			<Label id={id}>Start from a template</Label>
			<Select onValueChange={onValueChange} value={value ?? BLANK}>
				<SelectTrigger aria-labelledby={id} className="w-full">
					<SelectValue>{labelFor}</SelectValue>
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={BLANK}>Blank schedule</SelectItem>
					{options.map((option) => (
						<SelectItem
							disabled={option.disabledReason !== null}
							key={option.template.id}
							value={option.template.id}
						>
							<span className="grid">
								<span>{option.template.label}</span>
								{option.disabledReason ? (
									<span className="text-muted-foreground text-xs">
										{option.disabledReason}
									</span>
								) : null}
							</span>
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}
