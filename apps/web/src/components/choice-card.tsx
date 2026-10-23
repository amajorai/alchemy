import { cn } from "@alchemy/ui/lib/utils";
import { Check } from "lucide-react";
import { useCallback } from "react";

/**
 * A large selectable card backed by a visually hidden radio input, so groups
 * of cards get native keyboard (arrow keys) and screen reader semantics.
 */
export function ChoiceCard({
	name,
	value,
	checked,
	disabled,
	onSelect,
	className,
	children,
}: {
	name: string;
	value: string;
	checked: boolean;
	disabled?: boolean;
	onSelect: (value: string) => void;
	className?: string;
	children: React.ReactNode;
}) {
	const onChange = useCallback(() => onSelect(value), [onSelect, value]);
	return (
		<label
			className={cn(
				"relative flex cursor-pointer flex-col rounded-xl border bg-background p-4 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
				checked
					? "border-foreground bg-foreground/[0.03] ring-1 ring-foreground"
					: "hover:border-foreground/25 hover:bg-foreground/[0.02]",
				disabled && "cursor-not-allowed opacity-50 hover:border-border",
				className
			)}
			data-checked={checked || undefined}
		>
			<input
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
		</label>
	);
}
