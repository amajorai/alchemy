"use client";

import type { ScheduleTemplateId } from "@alchemy/shared/schedule-templates";
import { Button } from "@alchemy/ui/components/button";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { cn } from "@alchemy/ui/lib/utils";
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
		<li className="flex items-center justify-between gap-4 py-3">
			<div className={cn("min-w-0", disabled && "opacity-60")}>
				<p className="font-medium text-sm">{option.template.label}</p>
				<p className="truncate text-muted-foreground text-sm" id={reasonId}>
					{option.disabledReason ?? option.template.description}
					{!disabled && count > 1 ? ` Creates ${count} schedules.` : ""}
				</p>
			</div>
			<Button
				aria-describedby={reasonId}
				aria-label={`Use ${option.template.label}`}
				disabled={disabled}
				onClick={onClick}
				size="sm"
				variant="ghost"
			>
				Use
			</Button>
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
		<section aria-labelledby={headingId} className="w-full">
			<h3 className="pb-2 font-medium text-sm" id={headingId}>
				Start from a template
			</h3>
			<ul className="divide-y border-y">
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
