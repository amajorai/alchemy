"use client";

import { cn } from "@alchemy/ui/lib/utils";
import type * as React from "react";

function Label({ className, ...props }: React.ComponentProps<"label">) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: generic primitive; callers associate the control through `htmlFor` (or nesting) in `props`.
		<label
			className={cn(
				"flex select-none items-center gap-2 font-medium text-[13px] leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-50 group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50",
				className
			)}
			data-slot="label"
			{...props}
		/>
	);
}

export { Label };
