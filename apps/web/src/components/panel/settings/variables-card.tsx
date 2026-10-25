"use client";

import type { GameVariable } from "@alchemy/shared/games";
import { Badge } from "@alchemy/ui/components/badge";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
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
import { Eye, EyeOff, Loader2, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { PublicPlayAlert } from "@/components/public-play-alert";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { generalVariables } from "@/lib/panel/mods";
import { queryKeys } from "@/lib/query-keys";

import { usePanel } from "../panel-context";

/** Value the API uses for secrets that are set but not revealed. */
export const SECRET_MASK = "••••••";
const NUMERIC = /^-?\d+(\.\d+)?$/;

function initialValues(
	variables: GameVariable[],
	overrides: Record<string, string>
): Record<string, string> {
	return Object.fromEntries(
		variables.map((v) => [v.key, overrides[v.key] ?? v.default])
	);
}

function validate(variable: GameVariable, value: string): string | null {
	if (variable.type === "number" && value !== "" && !NUMERIC.test(value)) {
		return "Must be a number";
	}
	if (
		variable.type === "enum" &&
		variable.options &&
		!variable.options.includes(value)
	) {
		return "Pick one of the options";
	}
	return null;
}

function SecretInput({
	id,
	value,
	disabled,
	onChange,
}: {
	id: string;
	value: string;
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	const [reveal, setReveal] = useState(false);
	const masked = value === SECRET_MASK;
	const toggle = useCallback(() => setReveal((r) => !r), []);
	const handleChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			onChange(event.target.value),
		[onChange]
	);
	const onFocus = useCallback(
		(event: React.FocusEvent<HTMLInputElement>) => {
			// Typing into a masked secret replaces it entirely.
			if (masked) {
				event.currentTarget.select();
			}
		},
		[masked]
	);
	return (
		<div className="relative">
			<Input
				autoComplete="new-password"
				className="pr-9 font-mono"
				disabled={disabled}
				id={id}
				onChange={handleChange}
				onFocus={onFocus}
				placeholder="Not set"
				type={reveal && !masked ? "text" : "password"}
				value={value}
			/>
			<Button
				aria-label={reveal ? "Hide value" : "Show value"}
				className="absolute top-1/2 right-1 -translate-y-1/2"
				disabled={masked}
				onClick={toggle}
				size="icon-xs"
				title={
					masked
						? "Saved secrets can't be revealed — type to replace"
						: undefined
				}
				type="button"
				variant="ghost"
			>
				{reveal ? <EyeOff /> : <Eye />}
			</Button>
		</div>
	);
}

function VariableField({
	variable,
	value,
	onChange,
	error,
	locked,
}: {
	variable: GameVariable;
	value: string;
	onChange: (key: string, value: string) => void;
	error: string | null;
	locked: boolean;
}) {
	const id = useId();
	const disabled = locked || !variable.userEditable;
	const set = useCallback(
		(next: string) => onChange(variable.key, next),
		[onChange, variable.key]
	);
	const onInput = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => set(event.target.value),
		[set]
	);
	const onSwitch = useCallback(
		(checked: boolean) => set(checked ? "true" : "false"),
		[set]
	);
	const onSelect = useCallback(
		(next: string | null) => {
			if (next !== null) {
				set(next);
			}
		},
		[set]
	);

	let control: React.ReactNode;
	switch (variable.type) {
		case "boolean":
			control = (
				<div className="flex h-8 items-center">
					<Switch
						checked={value === "true"}
						disabled={disabled}
						id={id}
						onCheckedChange={onSwitch}
					/>
				</div>
			);
			break;
		case "enum":
			control = (
				<Select disabled={disabled} onValueChange={onSelect} value={value}>
					<SelectTrigger className="w-full" id={id}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{(variable.options ?? []).map((option) => (
							<SelectItem key={option} value={option}>
								{option}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			);
			break;
		case "secret":
			control = (
				<SecretInput disabled={disabled} id={id} onChange={set} value={value} />
			);
			break;
		default:
			control = (
				<Input
					aria-invalid={Boolean(error)}
					disabled={disabled}
					id={id}
					inputMode={variable.type === "number" ? "numeric" : undefined}
					onChange={onInput}
					placeholder={variable.default || undefined}
					value={value}
				/>
			);
	}

	return (
		<div className="grid gap-1.5">
			<div className="flex items-center gap-2">
				<Label htmlFor={id}>{variable.label}</Label>
				<code className="font-mono text-[11px] text-muted-foreground">
					{variable.key}
				</code>
				{variable.userEditable ? null : (
					<Badge variant="outline">read-only</Badge>
				)}
			</div>
			{control}
			{error ? <p className="text-destructive text-xs">{error}</p> : null}
			{!error && variable.description ? (
				<p className="text-muted-foreground text-xs">{variable.description}</p>
			) : null}
		</div>
	);
}

/**
 * Startup variables form generated from the game catalog. Defaults to the
 * general (ungrouped) variables; the Mods tab reuses it for the `workshop`
 * and `modpack` groups.
 */
export function VariablesCard({
	variables: variablesProp,
	title = "Startup variables",
	description,
	disabled = false,
	children,
}: {
	variables?: GameVariable[];
	title?: string;
	description?: React.ReactNode;
	/** Render read-only (caller lacks the permission to change them). */
	disabled?: boolean;
	/** Extra content above the fields (hints, links). */
	children?: React.ReactNode;
}) {
	const { server, game } = usePanel();
	const queryClient = useQueryClient();
	const variables = useMemo(
		() => variablesProp ?? generalVariables(game),
		[game, variablesProp]
	);
	const baseline = useMemo(
		() => initialValues(variables, server.variables),
		[variables, server.variables]
	);
	const [values, setValues] = useState(baseline);

	// Re-sync when the server is updated elsewhere (and the form isn't dirty).
	const [lastBaseline, setLastBaseline] = useState(baseline);
	useEffect(() => {
		if (baseline !== lastBaseline) {
			setValues((current) => {
				const dirty = variables.some(
					(v) => (current[v.key] ?? "") !== (lastBaseline[v.key] ?? "")
				);
				return dirty ? current : baseline;
			});
			setLastBaseline(baseline);
		}
	}, [baseline, variables, lastBaseline]);

	const changed = useMemo(() => {
		const diff: Record<string, string> = {};
		for (const variable of variables) {
			const next = values[variable.key] ?? "";
			if (
				variable.userEditable &&
				!disabled &&
				next !== (baseline[variable.key] ?? "")
			) {
				diff[variable.key] = next;
			}
		}
		return diff;
	}, [baseline, disabled, variables, values]);
	const errors = useMemo(
		() =>
			Object.fromEntries(
				variables.map((v) => [v.key, validate(v, values[v.key] ?? "")])
			),
		[variables, values]
	);
	const hasErrors = Object.values(errors).some(Boolean);
	const dirtyCount = Object.keys(changed).length;

	const mutation = useMutation({
		mutationFn: () => api.updateServer(server.id, { variables: changed }),
		onError: (error) =>
			toast.error(`Could not save variables: ${errorMessage(error)}`),
		onSuccess: (next) => {
			queryClient.setQueryData(queryKeys.server(server.id), next);
			const running =
				next.powerState === "running" || next.powerState === "starting";
			toast.success(
				running
					? "Saved — the server is restarting with the new settings"
					: "Saved — changes apply on next start"
			);
		},
	});

	const onChange = useCallback((key: string, value: string) => {
		setValues((prev) => ({ ...prev, [key]: value }));
	}, []);
	const reset = useCallback(() => setValues(baseline), [baseline]);
	const onSubmit = useCallback(
		(event: React.FormEvent) => {
			event.preventDefault();
			if (dirtyCount > 0 && !hasErrors) {
				mutation.mutate();
			}
		},
		[dirtyCount, hasErrors, mutation]
	);

	return (
		<Card>
			<form onSubmit={onSubmit}>
				<CardHeader>
					<CardTitle>{title}</CardTitle>
					<CardDescription>
						{description ?? (
							<>
								Passed to the {game.shortName} container as environment
								variables. Saving recreates the container; a running server
								restarts automatically.
							</>
						)}
					</CardDescription>
				</CardHeader>
				<CardContent className="grid gap-4 py-4 md:grid-cols-2">
					{children ? <div className="md:col-span-2">{children}</div> : null}
					<PublicPlayAlert
						className="grid gap-2 empty:hidden md:col-span-2"
						game={game}
						values={{ ...server.variables, ...values }}
					/>
					{variables.map((variable) => (
						<VariableField
							error={errors[variable.key] ?? null}
							key={variable.key}
							locked={disabled}
							onChange={onChange}
							value={values[variable.key] ?? ""}
							variable={variable}
						/>
					))}
				</CardContent>
				<CardFooter className="justify-end gap-2">
					{dirtyCount > 0 ? (
						<span className="mr-auto text-muted-foreground text-xs">
							{dirtyCount} unsaved change{dirtyCount === 1 ? "" : "s"}
						</span>
					) : null}
					<Button
						disabled={dirtyCount === 0 || mutation.isPending}
						onClick={reset}
						type="button"
						variant="ghost"
					>
						<RotateCcw /> Reset
					</Button>
					<Button
						disabled={dirtyCount === 0 || hasErrors || mutation.isPending}
						type="submit"
					>
						{mutation.isPending ? <Loader2 className="animate-spin" /> : null}
						Apply &amp; restart
					</Button>
				</CardFooter>
			</form>
		</Card>
	);
}
