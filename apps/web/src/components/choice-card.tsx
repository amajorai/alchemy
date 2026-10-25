import { cn } from "@alchemy/ui/lib/utils";
import { Check } from "lucide-react";
import { useCallback, useId } from "react";

/**
 * A large selectable card backed by a visually hidden radio input, so groups
 * of cards get native keyboard (arrow keys) and screen reader semantics.
 * A disabled card explains itself through `disabledReason`, which is wired
 * to the input's `aria-describedby` (v3 U7) instead of dimming the card.
 */
export function ChoiceCard({
	name,
	value,
	checked,
	disabled,
	disabledReason,
	onSelect,
	className,
	children,
}: {
	name: string;
	value: string;
	checked: boolean;
	disabled?: boolean;
	/** Shown (and announced) while `disabled`. */
	disabledReason?: string | null;
	onSelect: (value: string) => void;
	className?: string;
	children: React.ReactNode;
}) {
	const onChange = useCallback(() => onSelect(value), [onSelect, value]);
	const reasonId = useId();
	const reason = disabled && disabledReason ? disabledReason : null;
	return (
		<label
			className={cn(
				"relative flex cursor-pointer items-start gap-3 rounded-md border bg-background p-4 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background",
				checked ? "border-foreground" : "hover:border-foreground/30",
				disabled &&
					"cursor-not-allowed text-muted-foreground hover:border-border",
				className
			)}
			data-checked={checked || undefined}
		>
			<input
				aria-describedby={reason ? reasonId : undefined}
				checked={checked}
				className="sr-only"
				disabled={disabled}
				name={name}
				onChange={onChange}
				type="radio"
				value={value}
			/>
			<span
				aria-hidden
				className={cn(
					"mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
					checked
						? "border-foreground bg-foreground text-background"
						: "border-border"
				)}
			>
				{checked ? <Check className="size-3" strokeWidth={3} /> : null}
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				{children}
				{reason ? (
					<span className="mt-2 text-muted-foreground text-xs" id={reasonId}>
						{reason}
					</span>
				) : null}
			</span>
		</label>
	);
}
