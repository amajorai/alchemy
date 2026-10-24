"use client";

import {
	type GrantablePermission,
	PERMISSION_LABELS,
	type Permission,
} from "@alchemy/shared/permissions";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import { Label } from "@alchemy/ui/components/label";
import { cn } from "@alchemy/ui/lib/utils";
import { useCallback, useId } from "react";

import {
	INVITE_PRESETS,
	type InvitePreset,
	matchingPreset,
	type PermissionCheckState,
	permissionStates,
	togglePermission,
} from "@/lib/panel/access";

function PermissionCheckbox({
	state,
	disabled,
	onToggle,
}: {
	state: PermissionCheckState;
	disabled: boolean;
	onToggle: (permission: GrantablePermission, checked: boolean) => void;
}) {
	const id = useId();
	const { label, description } = PERMISSION_LABELS[state.permission];
	const onCheckedChange = useCallback(
		(checked: boolean) => onToggle(state.permission, checked),
		[onToggle, state.permission]
	);
	return (
		<div className="flex items-start gap-2">
			<Checkbox
				checked={state.checked}
				disabled={disabled || state.implied}
				id={id}
				onCheckedChange={onCheckedChange}
			/>
			<Label className="grid gap-0.5" htmlFor={id}>
				<span>
					{label}
					{state.implied ? (
						<span className="ml-1.5 font-normal text-[11px] text-muted-foreground">
							(included)
						</span>
					) : null}
				</span>
				<span className="font-normal text-muted-foreground text-xs">
					{description}
				</span>
			</Label>
		</div>
	);
}

function PresetButton({
	preset,
	active,
	disabled,
	onPick,
}: {
	preset: InvitePreset;
	active: boolean;
	disabled: boolean;
	onPick: (preset: InvitePreset) => void;
}) {
	const onClick = useCallback(() => onPick(preset), [onPick, preset]);
	return (
		<Button
			aria-pressed={active}
			disabled={disabled}
			onClick={onClick}
			size="sm"
			title={preset.description}
			type="button"
			variant={active ? "secondary" : "outline"}
		>
			{preset.label}
		</Button>
	);
}

/** Preset buttons + one checkbox per grantable permission (implied ones locked). */
export function PermissionPicker({
	value,
	onChange,
	disabled = false,
	className,
}: {
	value: GrantablePermission[];
	onChange: (next: GrantablePermission[]) => void;
	disabled?: boolean;
	className?: string;
}) {
	const states = permissionStates(value);
	const preset = matchingPreset(value);
	const onToggle = useCallback(
		(permission: GrantablePermission, checked: boolean) =>
			onChange(togglePermission(value, permission, checked)),
		[onChange, value]
	);
	const onPick = useCallback(
		(next: InvitePreset) => onChange([...next.permissions]),
		[onChange]
	);
	return (
		<div className={cn("grid gap-4", className)}>
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="mr-1 text-muted-foreground text-xs">Presets</span>
				{INVITE_PRESETS.map((item) => (
					<PresetButton
						active={preset?.label === item.label}
						disabled={disabled}
						key={item.label}
						onPick={onPick}
						preset={item}
					/>
				))}
			</div>
			<fieldset className="grid gap-3 sm:grid-cols-2">
				<legend className="sr-only">Permissions</legend>
				{states.map((state) => (
					<PermissionCheckbox
						disabled={disabled}
						key={state.permission}
						onToggle={onToggle}
						state={state}
					/>
				))}
			</fieldset>
		</div>
	);
}

/** Read-only permission chips (member rows, invite preview). */
export function PermissionChips({
	permissions,
	className,
}: {
	permissions: readonly Permission[];
	className?: string;
}) {
	const preset = matchingPreset(
		permissions.filter(
			(p): p is GrantablePermission => p !== "billing" && p !== "delete"
		)
	);
	if (preset?.label === "Admin") {
		return (
			<div className={cn("flex flex-wrap gap-1", className)}>
				<Badge variant="secondary">Admin · all permissions</Badge>
			</div>
		);
	}
	return (
		<div className={cn("flex flex-wrap gap-1", className)}>
			{permissions.map((permission) => (
				<Badge key={permission} variant="outline">
					{PERMISSION_LABELS[permission].label}
				</Badge>
			))}
		</div>
	);
}
