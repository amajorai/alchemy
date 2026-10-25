import type { ComponentStatus } from "@alchemy/shared/observability";
import { cn } from "@alchemy/ui/lib/utils";

import { formatDateTime } from "@/lib/panel/format";
import type { StatusViewModel, UptimeTone } from "@/lib/status";

const TONE_DOT: Record<ComponentStatus, string> = {
	degraded: "bg-warning",
	operational: "bg-success",
	outage: "bg-destructive",
};

/**
 * Colour plus height: bad days dip (degraded 3/4, outage 1/2) so they can
 * be told apart without colour. "No data" is a lighter grey that keeps 3:1
 * contrast on the black background.
 */
const BAR_TONE: Record<UptimeTone, string> = {
	degraded: "bg-warning",
	none: "bg-muted-foreground/25",
	operational: "bg-success",
	outage: "bg-destructive",
};

const BAR_HEIGHT: Record<UptimeTone, string> = {
	degraded: "h-3/4",
	none: "h-full",
	operational: "h-full",
	outage: "h-1/2",
};

/** Phones show the most recent month; wider screens the whole window. */
const MOBILE_DAYS = 30;

const LEGEND: { label: string; tone: UptimeTone }[] = [
	{ label: "Operational", tone: "operational" },
	{ label: "Degraded", tone: "degraded" },
	{ label: "Outage", tone: "outage" },
	{ label: "No data", tone: "none" },
];

function StatusDot({
	status,
	className,
}: {
	status: ComponentStatus;
	className?: string;
}) {
	return (
		<span
			aria-hidden
			className={cn(
				"inline-block size-1.5 shrink-0 rounded-full",
				TONE_DOT[status],
				className
			)}
		/>
	);
}

/** Overall banner, components and the 90-day uptime bar (v6 L12). */
export function StatusBoard({ model }: { model: StatusViewModel }) {
	return (
		<div className="grid gap-10">
			<section aria-live="polite" className="flex items-center gap-3">
				<StatusDot className="size-2" status={model.banner.tone} />
				<div className="min-w-0 flex-1">
					<h2 className="font-medium">{model.banner.title}</h2>
					<p className="text-[13px] text-muted-foreground">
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
				<ul className="divide-y border-y">
					{model.components.map((component) => (
						<li
							className="flex items-center justify-between gap-3 py-3 text-sm"
							key={component.id}
						>
							<span>{component.label}</span>
							<span className="flex items-center gap-2 text-[13px] text-muted-foreground">
								<StatusDot status={component.status} />
								{component.statusLabel}
							</span>
						</li>
					))}
				</ul>
			</section>
			{model.history ? (
				<section aria-labelledby="status-history">
					<div className="mb-3 flex items-baseline justify-between gap-2">
						<h2 className="font-medium text-sm" id="status-history">
							Last <span className="sm:hidden">{MOBILE_DAYS}</span>
							<span className="hidden sm:inline">{model.history.length}</span>{" "}
							days
						</h2>
						{model.uptimeLabel ? (
							<span className="text-[13px] text-muted-foreground tabular-nums">
								{model.uptimeLabel} uptime
							</span>
						) : null}
					</div>
					{/* Decorative for assistive tech: the incident list below carries
					    the same information as text. Titles stay for mouse users. */}
					<div
						aria-hidden
						className="flex h-8 items-end justify-between gap-[2px]"
					>
						{model.history.map((bar, index) => (
							<span
								className={cn(
									"w-full max-w-[6px] flex-1 rounded-[1px]",
									BAR_TONE[bar.tone],
									BAR_HEIGHT[bar.tone],
									index < (model.history?.length ?? 0) - MOBILE_DAYS &&
										"hidden sm:block"
								)}
								key={bar.date}
								title={bar.label}
							/>
						))}
					</div>
					<div
						aria-hidden
						className="mt-2 flex justify-between text-muted-foreground text-xs"
					>
						<span>
							<span className="sm:hidden">{MOBILE_DAYS}</span>
							<span className="hidden sm:inline">{model.history.length}</span>{" "}
							days ago
						</span>
						<span>Today</span>
					</div>
					<ul
						aria-label="Legend"
						className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-xs"
					>
						{LEGEND.map((item) => (
							<li className="flex items-center gap-1.5" key={item.tone}>
								<span
									aria-hidden
									className={cn(
										"inline-block h-3 w-1.5 rounded-[1px]",
										BAR_TONE[item.tone]
									)}
								/>
								{item.label}
							</li>
						))}
					</ul>
					<h3 className="mt-6 font-medium text-sm">Days with incidents</h3>
					{model.incidents.length === 0 ? (
						<p className="mt-1 text-[13px] text-muted-foreground">
							No incidents in the last {model.history.length} days.
						</p>
					) : (
						<ul className="mt-1 grid gap-1 text-[13px]">
							{model.incidents.map((bar) => (
								<li className="flex items-center gap-2" key={bar.date}>
									<StatusDot status={bar.tone} />
									{bar.label}
								</li>
							))}
						</ul>
					)}
				</section>
			) : null}
		</div>
	);
}
