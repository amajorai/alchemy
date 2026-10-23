"use client";

import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import type { AnyFieldApi } from "@tanstack/react-form";
import { useCallback } from "react";

/** Text input bound to a TanStack Form field, with accessible error output. */
export function AuthField({
	field,
	label,
	type = "text",
	autoComplete,
}: {
	field: AnyFieldApi;
	label: string;
	type?: "text" | "email" | "password";
	autoComplete?: string;
}) {
	const onChange = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			field.handleChange(event.target.value),
		[field]
	);
	const errors = (
		field.state.meta.errors as ({ message?: string } | undefined)[]
	)
		.map((error) => error?.message)
		.filter((message): message is string => Boolean(message));
	const errorId = `${field.name}-error`;

	return (
		<div className="space-y-2">
			<Label htmlFor={field.name}>{label}</Label>
			<Input
				aria-describedby={errors.length ? errorId : undefined}
				aria-invalid={errors.length ? true : undefined}
				autoComplete={autoComplete}
				id={field.name}
				name={field.name}
				onBlur={field.handleBlur}
				onChange={onChange}
				type={type}
				value={field.state.value as string}
			/>
			{errors.length ? (
				<p className="text-destructive text-xs" id={errorId}>
					{errors.join(". ")}
				</p>
			) : null}
		</div>
	);
}
