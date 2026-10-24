"use client";

import type {
	MetricSeries,
	MetricsInsights,
	MetricsRange,
	MetricsResponse,
} from "@alchemy/shared/metrics";
import { PLANS } from "@alchemy/shared/plans";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Skeleton } from "@alchemy/ui/components/skeleton";
import { cn } from "@alchemy/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CalendarClock, Loader2, TrendingUp } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";
import { toast } from "sonner";

import { ApiRequestError, api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { formatMemory } from "@/lib/format";
import { formatBytes, formatPercent, formatRate } from "@/lib/panel/format";
import {
	formatHour,
	formatMetricValue,
	hasEnoughSamples,
	hasQuietHoursSchedules,
	latestValue,
	METRICS_RANGE_OPTIONS,
	METRICS_RANGE_PARAM,
	metricsRefetchInterval,
	missingQuietHoursSchedules,
	parseMetricsRange,
	rangeCaption,
	seriesLine,
	seriesPeak,
} from "@/lib/panel/metrics";
import { panelKeys } from "@/lib/panel/queries";
import { useServerSocket } from "@/lib/panel/use-server-socket";

import { AreaChart, HistoryChart } from "../charts";
import { usePanel } from "../panel-context";

const REQUESTED_SERIES: readonly MetricSeries[] = [
	"cpu",
	"memory",
	"players",
	"netRx",
	"netTx",
];

function ChartCard({
	title,
	value,
	sub,
	children,
}: {
	title: string;
	value: string;
	sub?: string;
	children: React.ReactNode;
}) {
	return (
		<Card size="sm">
			<CardHeader>
				<CardDescription>{title}</CardDescription>
				<CardTitle className="font-semibold text-2xl tabular-nums tracking-[-0.03em]">
					{value}
				</CardTitle>
				{sub ? (
					<CardAction className="text-muted-foreground text-xs">
						{sub}
					</CardAction>
				) : null}
			</CardHeader>
			<CardContent>{children}</CardContent>
		</Card>
	);
}

/** Live charts from the socket's stats frames (older APIs without /metrics). */
export function LiveCharts() {
	const { plan } = usePanel();
	const { stats, statsHistory } = useServerSocket();
	const cpuMax = Math.max(1, plan.vcpu) * 100;
	const last = statsHistory.at(-1);
	return (
		<div className="grid gap-4 md:grid-cols-3">
			<ChartCard
				sub={`${plan.vcpu} vCPU`}
				title="CPU"
				value={stats ? formatPercent(stats.cpuPercent) : "—"}
			>
				<AreaChart
					className="text-foreground"
					label="CPU usage over the last minutes"
					max={cpuMax}
					values={statsHistory.map((p) => p.cpuPercent)}
				/>
			</ChartCard>
			<ChartCard
				sub={stats ? `of ${formatBytes(stats.memoryLimitBytes)}` : undefined}
				title="Memory"
				value={stats ? formatBytes(stats.memoryBytes) : "—"}
			>
				<AreaChart
					className="text-muted-foreground"
					label="Memory usage over the last minutes"
					max={100}
					values={statsHistory.map((p) => p.memoryPercent)}
				/>
			</ChartCard>
			<ChartCard
				sub={last ? `↑ ${formatRate(last.netTxRate)}` : undefined}
				title="Network"
				value={last ? `↓ ${formatRate(last.netRxRate)}` : "—"}
			>
				<AreaChart
					className="text-foreground/70"
					label="Network receive (solid) and transmit (dashed) rate"
					secondary={statsHistory.map((p) => p.netTxRate)}
					values={statsHistory.map((p) => p.netRxRate)}
				/>
			</ChartCard>
		</div>
	);
}

function RangePicker({
	range,
	onChange,
}: {
	range: MetricsRange;
	onChange: (range: MetricsRange) => void;
}) {
	return (
		<fieldset className="flex rounded-md border p-0.5">
			<legend className="sr-only">Time range</legend>
			{METRICS_RANGE_OPTIONS.map((option) => (
				<RangeButton
					active={option.value === range}
					key={option.value}
					label={option.label}
					onChange={onChange}
					value={option.value}
				/>
			))}
		</fieldset>
	);
}

function RangeButton({
	active,
	label,
	value,
	onChange,
}: {
	active: boolean;
	label: string;
	value: MetricsRange;
	onChange: (range: MetricsRange) => void;
}) {
	const onClick = useCallback(() => onChange(value), [onChange, value]);
	return (
		<Button
			aria-pressed={active}
			className={cn("h-6 rounded-sm px-2 font-mono text-[11px]")}
			onClick={onClick}
			size="xs"
			variant={active ? "secondary" : "ghost"}
		>
			{label}
		</Button>
	);
}

function MetricChart({
	data,
	series,
	title,
	top,
	secondary,
	sub,
}: {
	data: MetricsResponse;
	series: MetricSeries;
	title: string;
	top: number;
	/** Draw another series as the grey line instead of this series' max. */
	secondary?: MetricSeries;
	sub?: string;
}) {
	const points = data.series[series];
	const current = latestValue(points);
	const grey = secondary
		? seriesLine(data.series[secondary], "avg")
		: seriesLine(points, "max");
	const peak = seriesPeak(points);
	return (
		<ChartCard
			sub={sub ?? `peak ${formatMetricValue(series, peak)}`}
			title={title}
			value={current === null ? "—" : formatMetricValue(series, current)}
		>
			<HistoryChart
				avg={seriesLine(points, "avg")}
				label={`${title}, ${secondary ? "received (white) and sent (grey)" : "average (white) and maximum (grey)"}, ${rangeCaption(data.range)} to now`}
				max={grey}
				top={Math.max(top, 1)}
			/>
			<div className="mt-1.5 flex justify-between font-mono text-[10px] text-muted-foreground">
				<span>{rangeCaption(data.range)}</span>
				<span>now</span>
			</div>
		</ChartCard>
	);
}

function UpgradeSuggestion({
	upgrade,
}: {
	upgrade: NonNullable<MetricsInsights["upgrade"]>;
}) {
	const { basePath, can, plan } = usePanel();
	const target = PLANS[upgrade.suggestedPlanId];
	const hours = Math.round(upgrade.minutesAbove / 60);
	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<TrendingUp className="size-4 text-muted-foreground" /> Running out of
					memory
				</CardTitle>
				<CardDescription>
					Memory was above 90% for about {hours} hour{hours === 1 ? "" : "s"} in
					the last day. {target.name} gives the game{" "}
					{formatMemory(target.memoryMb - plan.memoryMb)} more.
				</CardDescription>
				{can("billing") ? (
					<CardAction>
						<Button
							nativeButton={false}
							render={<Link href={`${basePath}/settings` as Route} />}
							size="sm"
							variant="outline"
						>
							Upgrade <ArrowUpRight />
						</Button>
					</CardAction>
				) : null}
			</CardHeader>
		</Card>
	);
}

function HibernateSuggestion({
	window,
}: {
	window: NonNullable<MetricsInsights["hibernateSchedule"]>;
}) {
	const { server } = usePanel();
	const queryClient = useQueryClient();
	const schedules = useQuery({
		queryFn: () => api.schedules.list(server.id),
		queryKey: panelKeys.schedules(server.id),
		staleTime: 60_000,
	});
	const create = useMutation({
		mutationFn: async () => {
			// Only what is missing, so a retry after a partial failure finishes
			// the pair instead of duplicating the first schedule.
			const missing = missingQuietHoursSchedules(
				window,
				schedules.data?.schedules
			);
			await Promise.all(
				missing.map((input) => api.schedules.create(server.id, input))
			);
		},
		onError: (error) =>
			toast.error(`Could not create the schedules: ${errorMessage(error)}`),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: panelKeys.schedules(server.id),
			}),
		onSuccess: () => toast.success("Quiet-hours schedules created"),
	});
	const onCreate = useCallback(() => create.mutate(), [create]);
	if (!schedules.data || hasQuietHoursSchedules(schedules.data.schedules)) {
		return null;
	}
	const partial =
		missingQuietHoursSchedules(window, schedules.data.schedules).length === 1;
	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<CalendarClock className="size-4 text-muted-foreground" /> Nobody
					plays {formatHour(window.startHour)}–{formatHour(window.endHour)}
				</CardTitle>
				<CardDescription>
					{partial
						? "One of the two quiet-hours schedules is missing. Finish the setup so the server hibernates and wakes again before players return."
						: `Hibernate for those ${window.hours} hours every day (${window.timezone}) and wake up again before players return.`}
				</CardDescription>
				<CardAction>
					<Button
						disabled={create.isPending}
						onClick={onCreate}
						size="sm"
						variant="outline"
					>
						{create.isPending ? <Loader2 className="animate-spin" /> : null}
						{partial ? "Finish setup" : "Create schedule"}
					</Button>
				</CardAction>
			</CardHeader>
		</Card>
	);
}

function Insights({ insights }: { insights: MetricsInsights }) {
	const { can } = usePanel();
	const { upgrade } = insights;
	const quiet = can("schedules") ? insights.hibernateSchedule : null;
	if (!(upgrade || quiet)) {
		return null;
	}
	return (
		<div className="grid gap-4 md:grid-cols-2">
			{upgrade ? <UpgradeSuggestion upgrade={upgrade} /> : null}
			{quiet ? <HibernateSuggestion window={quiet} /> : null}
		</div>
	);
}

function isMissingEndpoint(error: unknown): boolean {
	return (
		error instanceof ApiRequestError &&
		(error.status === 404 || error.status === 501)
	);
}

/**
 * Metrics history on Overview (v4 F11): 1h/24h/7d/30d (in the URL as
 * `?range=`), monochrome charts, upgrade and quiet-hours suggestions. Falls
 * back to the live socket charts on APIs without `/metrics`.
 */
export function MetricsSection({ live }: { live: boolean }) {
	const { server, plan } = usePanel();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const range = parseMetricsRange(searchParams.get(METRICS_RANGE_PARAM));
	const query = useQuery({
		queryFn: () => api.metrics(server.id, range, REQUESTED_SERIES),
		queryKey: panelKeys.metrics(server.id, range),
		refetchInterval: live ? metricsRefetchInterval(range) : false,
		refetchIntervalInBackground: false,
		retry: (count, error) => !isMissingEndpoint(error) && count < 2,
		staleTime: 30_000,
	});
	const setRange = useCallback(
		(next: MetricsRange) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set(METRICS_RANGE_PARAM, next);
			router.replace(`${pathname}?${params.toString()}` as Route, {
				scroll: false,
			});
		},
		[pathname, router, searchParams]
	);

	if (isMissingEndpoint(query.error)) {
		return live ? <LiveCharts /> : null;
	}
	const { data } = query;
	let charts: React.ReactNode;
	if (query.isPending) {
		charts = (
			<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
				{["cpu", "memory", "players", "network"].map((key) => (
					<Skeleton className="h-36 rounded-xl" key={key} />
				))}
			</div>
		);
	} else if (!data) {
		charts = (
			<p className="text-muted-foreground text-sm">
				Couldn't load metrics: {errorMessage(query.error)}
			</p>
		);
	} else if (hasEnoughSamples(data.sampleCount)) {
		const memoryTop =
			data.limits.memoryLimitBytes ?? seriesPeak(data.series.memory);
		charts = (
			<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
				<MetricChart
					data={data}
					series="cpu"
					title="CPU"
					top={Math.max(1, data.limits.vcpu || plan.vcpu) * 100}
				/>
				<MetricChart
					data={data}
					series="memory"
					sub={
						data.limits.memoryLimitBytes
							? `of ${formatBytes(data.limits.memoryLimitBytes)}`
							: undefined
					}
					title="Memory"
					top={memoryTop}
				/>
				<MetricChart
					data={data}
					series="players"
					title="Players"
					top={Math.max(1, seriesPeak(data.series.players))}
				/>
				<MetricChart
					data={data}
					secondary="netTx"
					series="netRx"
					sub={`sent ${formatBytes(latestValue(data.series.netTx) ?? 0)}`}
					title="Network in"
					top={Math.max(
						seriesPeak(data.series.netRx),
						seriesPeak(data.series.netTx)
					)}
				/>
			</div>
		);
	} else {
		charts = (
			<div className="flex h-36 items-center justify-center rounded-xl border border-dashed text-muted-foreground text-sm">
				Collecting data…
			</div>
		);
	}

	return (
		<section aria-labelledby="metrics-heading" className="grid gap-3">
			<div className="flex items-center justify-between gap-3">
				<h2 className="label-caps" id="metrics-heading">
					Metrics
				</h2>
				<RangePicker onChange={setRange} range={range} />
			</div>
			{charts}
			{data ? <Insights insights={data.insights} /> : null}
		</section>
	);
}
