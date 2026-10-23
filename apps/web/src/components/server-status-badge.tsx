import type { ServerStatus } from "@alchemy/shared/api";
import type { PowerState } from "@alchemy/shared/protocol";
import { cn } from "@alchemy/ui/lib/utils";

import { getStatusView, type StatusTone } from "@/lib/server-status";

const TONE_CLASSES: Record<StatusTone, { badge: string; dot: string }> = {
	danger: {
		badge: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
		dot: "bg-red-500",
	},
	info: {
		badge: "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400",
		dot: "bg-sky-500",
	},
	muted: {
		badge: "border-border bg-muted/50 text-muted-foreground",
		dot: "bg-muted-foreground/60",
	},
	success: {
		badge:
			"border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
		dot: "bg-emerald-500",
	},
	warning: {
		badge:
			"border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
		dot: "bg-amber-500",
	},
};

export function ServerStatusBadge({
	status,
	powerState,
	className,
}: {
	status: ServerStatus;
	powerState: PowerState | null;
	className?: string;
}) {
	const view = getStatusView(status, powerState);
	const tone = TONE_CLASSES[view.tone];
	return (
		<span
			className={cn(
				"inline-flex h-6 shrink-0 items-center gap-1.5 border px-2 font-medium text-xs",
				tone.badge,
				className
			)}
			data-status={status}
			title={status === "active" ? `VM online · game ${view.label}` : undefined}
		>
			<span aria-hidden className="relative flex size-2">
				{view.pulse ? (
					<span
						className={cn(
							"absolute inline-flex size-full animate-ping rounded-full opacity-60",
							tone.dot
						)}
					/>
				) : null}
				<span
					className={cn("relative inline-flex size-2 rounded-full", tone.dot)}
				/>
			</span>
			{view.label}
		</span>
	);
}
