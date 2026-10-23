"use client";

import { Button } from "@alchemy/ui/components/button";
import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

export function CopyButton({
	value,
	label = "Copy",
	className,
}: {
	value: string;
	label?: string;
	className?: string;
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
			} catch {
				toast.error("Could not access the clipboard");
			}
		},
		[value]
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
