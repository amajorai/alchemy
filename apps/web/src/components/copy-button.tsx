"use client";

import { Button } from "@alchemy/ui/components/button";
import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

export function CopyButton({
	value,
	label = "Copy",
	className,
	onCopied,
}: {
	value: string;
	label?: string;
	className?: string;
	/** Called after a successful copy. */
	onCopied?: () => void;
}) {
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!copied) {
			return;
		}
		const timer = window.setTimeout(() => setCopied(false), 1500);
		return () => window.clearTimeout(timer);
	}, [copied]);

	const copy = useCallback(
		async (event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			try {
				await navigator.clipboard.writeText(value);
				setCopied(true);
				onCopied?.();
			} catch {
				toast.error("Could not access the clipboard");
			}
		},
		[onCopied, value]
	);

	return (
		<Button
			aria-label={copied ? "Copied" : label}
			className={className}
			onClick={copy}
			size="icon-xs"
			title={label}
			type="button"
			variant="ghost"
		>
			{copied ? <Check className="text-emerald-500" /> : <Copy />}
		</Button>
	);
}
