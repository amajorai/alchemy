import type { ServerStatus } from "@alchemy/shared/api";
import type { PowerState } from "@alchemy/shared/protocol";
import { cn } from "@alchemy/ui/lib/utils";

import { getStatusView, type StatusTone } from "@/lib/server-status";

const TONE_CLASSES: Record<StatusTone, { badge: string; dot: string }> = {
	danger: {
		badge: "text-red-600 dark:text-red-400",
		dot: "bg-red-500",
	},
	// Hibernated / hibernating: neutral, like stopped (color only for meaning).
	info: {
		badge: "text-foreground/80",
		dot: "bg-neutral-400",
	},
	muted: {
		badge: "text-muted-foreground",
		dot: "bg-neutral-500",
	},
	success: {
		badge: "text-foreground",
		dot: "bg-emerald-500",
	},
	warning: {
		badge: "text-foreground",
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
				"inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 font-medium text-xs",
				tone.badge,
				className
			)}
			data-status={status}
			title={status === "active" ? `VM online · game ${view.label}` : undefined}
		>
			<span aria-hidden className="relative flex size-2">
				<span
					className={cn(
						"relative inline-flex size-2 rounded-full",
						tone.dot,
						view.pulse && "animate-status"
					)}
				/>
			</span>
			{view.label}
		</span>
	);
}
