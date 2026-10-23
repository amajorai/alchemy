import { cn } from "@alchemy/ui/lib/utils";

import { FREE_PRICE_LABEL, FREE_PRICE_NOTE } from "@/lib/plans-view";

/**
 * A price that is struck through and labelled "Free during beta" when the
 * deployment runs without billing (`billingMode === "free"`, v3 U1), so the
 * plans still show what they will cost without promising a charge today.
 */
export function PriceTag({
	free,
	children,
	className,
	showNote = false,
}: {
	free: boolean;
	children: React.ReactNode;
	className?: string;
	/** Also show the "No card required" line under the label. */
	showNote?: boolean;
}) {
	if (!free) {
		return <div className={className}>{children}</div>;
	}
	return (
		<div className={cn("flex flex-col gap-0.5", className)}>
			<div className="text-muted-foreground">
				<span className="sr-only">Regular price </span>
				<del className="decoration-1">{children}</del>
			</div>
			<span className="font-medium text-foreground text-sm">
				{FREE_PRICE_LABEL}
			</span>
			{showNote ? (
				<span className="text-muted-foreground text-xs">{FREE_PRICE_NOTE}</span>
			) : null}
		</div>
	);
}
