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
				"relative flex cursor-pointer flex-col border bg-card p-4 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
				checked
					? "border-violet-500 ring-1 ring-violet-500/40"
					: "hover:border-foreground/30",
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
				<span className="absolute top-3 right-3 flex size-5 items-center justify-center bg-violet-600 text-white">
					<Check className="size-3.5" />
				</span>
			) : null}
			{children}
		</label>
	);
}
