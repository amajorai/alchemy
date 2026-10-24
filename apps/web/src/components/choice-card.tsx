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
				"relative flex cursor-pointer flex-col rounded-xl border bg-background p-4 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background",
				checked
					? "border-foreground bg-foreground/[0.03] ring-1 ring-foreground"
					: "hover:border-foreground/25 hover:bg-foreground/[0.02]",
				disabled &&
					"cursor-not-allowed border-dashed bg-transparent text-muted-foreground hover:border-border hover:bg-transparent",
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
			{checked ? (
				<span className="absolute top-3 right-3 flex size-5 items-center justify-center rounded-full bg-foreground text-background">
					<Check className="size-3" strokeWidth={3} />
				</span>
			) : null}
			{children}
			{reason ? (
				<span
					className="mt-2 text-amber-600 text-xs dark:text-amber-400"
					id={reasonId}
				>
					{reason}
				</span>
			) : null}
		</label>
	);
}
