import type { ServerStatus } from "@alchemy/shared/api";
import type { PowerState } from "@alchemy/shared/protocol";
import { cn } from "@alchemy/ui/lib/utils";

import { getStatusView, type StatusTone } from "@/lib/server-status";

const TONE_CLASSES: Record<StatusTone, { badge: string; dot: string }> = {
	danger: {
		badge: "text-destructive",
		dot: "bg-destructive",
	},
	// Hibernated / hibernating: neutral, like stopped (color only for meaning).
	info: {
		badge: "text-muted-foreground",
		dot: "bg-neutral-400",
	},
	muted: {
		badge: "text-muted-foreground",
		dot: "bg-neutral-500",
	},
	success: {
		badge: "text-foreground",
		dot: "bg-success",
	},
	warning: {
		badge: "text-foreground",
		dot: "bg-warning",
	},
};

export function ServerStatusBadge({
	status,
	powerState,
	className,
	live = true,
}: {
	status: ServerStatus;
	powerState: PowerState | null;
	className?: string;
	/**
	 * Announce changes politely (v3 U4). Turn off where many badges render
	 * at once (dashboard lists) so screen readers are not flooded.
	 */
	live?: boolean;
}) {
	const view = getStatusView(status, powerState);
	const tone = TONE_CLASSES[view.tone];
	return (
		<span
			aria-live={live ? "polite" : undefined}
			className={cn(
				"inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap text-[13px]",
				tone.badge,
				className
			)}
			data-status={status}
			role={live ? "status" : undefined}
			title={status === "active" ? `VM online · game ${view.label}` : undefined}
		>
			<span aria-hidden className="relative flex size-1.5">
				<span
					className={cn(
						"relative inline-flex size-1.5 rounded-full",
						tone.dot,
						view.pulse && "animate-status"
					)}
				/>
			</span>
			{view.label}
		</span>
	);
}
