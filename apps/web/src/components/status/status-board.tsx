import type { ComponentStatus } from "@alchemy/shared/observability";
import { cn } from "@alchemy/ui/lib/utils";
import { CircleAlert, CircleCheck, CircleX } from "lucide-react";

import { formatDateTime } from "@/lib/panel/format";
import type { StatusViewModel, UptimeTone } from "@/lib/status";

const TONE_TEXT: Record<ComponentStatus, string> = {
	degraded: "text-amber-500",
	operational: "text-emerald-500",
	outage: "text-red-500",
};

const STATUS_ICONS: Record<ComponentStatus, typeof CircleCheck> = {
	degraded: CircleAlert,
	operational: CircleCheck,
	outage: CircleX,
};

const BAR_TONE: Record<UptimeTone, string> = {
	degraded: "bg-amber-500",
	none: "bg-muted",
	operational: "bg-emerald-500",
	outage: "bg-red-500",
};

function StatusIcon({
	status,
	className,
}: {
	status: ComponentStatus;
	className?: string;
}) {
	const Icon = STATUS_ICONS[status];
	return <Icon aria-hidden className={cn(TONE_TEXT[status], className)} />;
}

/** Overall banner, components and the 90-day uptime bar (v6 L12). */
export function StatusBoard({ model }: { model: StatusViewModel }) {
	return (
		<div className="grid gap-6">
			<section
				aria-live="polite"
				className="flex items-center gap-3 rounded-xl border px-5 py-4"
			>
				<StatusIcon className="size-5" status={model.banner.tone} />
				<div className="min-w-0 flex-1">
					<h2 className="font-medium">{model.banner.title}</h2>
					<p className="text-muted-foreground text-xs">
						Checked{" "}
						<time dateTime={model.checkedAt}>
							{formatDateTime(model.checkedAt)}
						</time>
					</p>
				</div>
			</section>
			<section aria-labelledby="status-components">
				<h2 className="sr-only" id="status-components">
					Components
				</h2>
				<ul className="divide-y rounded-xl border">
					{model.components.map((component) => (
						<li
							className="flex items-center justify-between gap-3 px-5 py-3.5 text-sm"
							key={component.id}
						>
							<span>{component.label}</span>
							<span
								className={cn(
									"flex items-center gap-1.5 text-xs",
									TONE_TEXT[component.status]
								)}
							>
								<StatusIcon className="size-3.5" status={component.status} />
								{component.statusLabel}
							</span>
						</li>
					))}
				</ul>
			</section>
			{model.history ? (
				<section
					aria-labelledby="status-history"
					className="rounded-xl border px-5 py-4"
				>
					<div className="mb-3 flex items-baseline justify-between gap-2">
						<h2 className="font-medium text-sm" id="status-history">
							Last {model.history.length} days
						</h2>
						{model.uptimeLabel ? (
							<span className="text-muted-foreground text-xs">
								{model.uptimeLabel} uptime
							</span>
						) : null}
					</div>
					<div
						aria-label={`Daily uptime for the last ${model.history.length} days${model.uptimeLabel ? `, ${model.uptimeLabel} on average` : ""}`}
						className="flex h-8 items-stretch gap-px"
						role="img"
					>
						{model.history.map((bar) => (
							<span
								className={cn("flex-1 rounded-[1px]", BAR_TONE[bar.tone])}
								key={bar.date}
								title={bar.label}
							/>
						))}
					</div>
					<div className="mt-2 flex justify-between text-muted-foreground text-xs">
						<span>{model.history.length} days ago</span>
						<span>Today</span>
					</div>
				</section>
			) : null}
		</div>
	);
}
