"use client";

import type { GameEula } from "@alchemy/shared/games";
import { Checkbox } from "@alchemy/ui/components/checkbox";
import { ExternalLink } from "lucide-react";
import { useCallback, useId } from "react";

/**
 * "I accept the Minecraft EULA" (v5 B7): required before a server of a
 * game with an EULA is created or (re)started.
 */
export function EulaCheckbox({
	eula,
	checked,
	onCheckedChange,
	error,
	disabled,
}: {
	eula: GameEula;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	error?: string | null;
	disabled?: boolean;
}) {
	const id = useId();
	const errorId = `${id}-error`;
	const onChange = useCallback(
		(next: boolean) => onCheckedChange(next),
		[onCheckedChange]
	);
	return (
		<div className="grid gap-1.5">
			<div className="flex items-start gap-2.5">
				<Checkbox
					aria-describedby={error ? errorId : undefined}
					aria-invalid={error ? true : undefined}
					aria-required
					checked={checked}
					className="mt-0.5"
					disabled={disabled}
					id={id}
					onCheckedChange={onChange}
				/>
				<label className="text-xs leading-relaxed" htmlFor={id}>
					I have read and accept the{" "}
					<a
						className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
						href={eula.url}
						rel="noopener noreferrer"
						target="_blank"
					>
						{eula.name}
						<ExternalLink aria-hidden className="size-3" />
						<span className="sr-only"> (opens in a new tab)</span>
					</a>
					. The server can't start until it is accepted.
				</label>
			</div>
			{error ? (
				<p className="text-destructive text-xs" id={errorId} role="alert">
					{error}
				</p>
			) : null}
		</div>
	);
}
