"use client";

import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import type { AnyFieldApi } from "@tanstack/react-form";
import { Eye, EyeOff } from "lucide-react";
import { useCallback, useState } from "react";

/**
 * Text input bound to a TanStack Form field, with accessible error output,
 * an optional hint (both wired to `aria-describedby`) and a show/hide
 * toggle for passwords (v3 U6).
 */
export function AuthField({
	field,
	label,
	type = "text",
	autoComplete,
	hint,
	inputMode,
	autoFocus,
	disabled,
}: {
	field: AnyFieldApi;
	label: string;
	type?: "text" | "email" | "password";
	autoComplete?: string;
	hint?: string;
	/** v6: `numeric` for one-time codes. */
	inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
	autoFocus?: boolean;
	disabled?: boolean;
}) {
	const [revealed, setRevealed] = useState(false);
	const toggleReveal = useCallback(() => setRevealed((value) => !value), []);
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
	const hintId = `${field.name}-hint`;
	const describedBy =
		[hint ? hintId : null, errors.length ? errorId : null]
			.filter(Boolean)
			.join(" ") || undefined;
	const isPassword = type === "password";

	return (
		<div className="space-y-2">
			<Label htmlFor={field.name}>{label}</Label>
			<div className="relative">
				<Input
					aria-describedby={describedBy}
					aria-invalid={errors.length ? true : undefined}
					autoComplete={autoComplete}
					autoFocus={autoFocus}
					className={isPassword ? "pr-9" : undefined}
					disabled={disabled}
					id={field.name}
					inputMode={inputMode}
					name={field.name}
					onBlur={field.handleBlur}
					onChange={onChange}
					type={isPassword && revealed ? "text" : type}
					value={field.state.value as string}
				/>
				{isPassword ? (
					<button
						aria-controls={field.name}
						aria-label={revealed ? "Hide password" : "Show password"}
						aria-pressed={revealed}
						className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
						onClick={toggleReveal}
						type="button"
					>
						{revealed ? (
							<EyeOff aria-hidden className="size-4" />
						) : (
							<Eye aria-hidden className="size-4" />
						)}
					</button>
				) : null}
			</div>
			{hint ? (
				<p className="text-muted-foreground text-xs" id={hintId}>
					{hint}
				</p>
			) : null}
			{errors.length ? (
				<p className="text-destructive text-xs" id={errorId}>
					{errors.join(". ")}
				</p>
			) : null}
		</div>
	);
}

/** Form-level error (wrong password, taken email…) announced as an alert. */
export function FormError({ message }: { message: string | null }) {
	if (!message) {
		return null;
	}
	return (
		<div
			className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-sm"
			role="alert"
		>
			{message}
		</div>
	);
}
