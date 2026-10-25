"use client";

import { cn } from "@alchemy/ui/lib/utils";
import { useId } from "react";

import { clampPercent } from "@/lib/panel/format";

const VIEW_WIDTH = 100;

function buildPath(values: number[], max: number, height: number) {
	if (values.length === 0) {
		return { area: "", line: "" };
	}
	const safeMax = max > 0 ? max : 1;
	const series =
		values.length === 1 ? [values[0] ?? 0, values[0] ?? 0] : values;
	const step = VIEW_WIDTH / (series.length - 1);
	const coords = series.map((value, index) => {
		const ratio = Math.min(1, Math.max(0, value / safeMax));
		// Keep a 1px margin so the stroke is not clipped at the edges.
		const y = height - 1 - ratio * (height - 2);
		return [index * step, y] as const;
	});
	const line = coords
		.map(
			([x, y], index) =>
				`${index === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`
		)
		.join(" ");
	const area = `${line} L${VIEW_WIDTH},${height} L0,${height} Z`;
	return { area, line };
}

/**
 * Lightweight responsive area chart (inline SVG, no chart dependency).
 * Color comes from `currentColor`, so set it with a text-* class.
 */
export function AreaChart({
	values,
	max,
	height = 40,
	className,
	label,
	secondary,
}: {
	values: number[];
	/** Y-axis maximum; defaults to the largest value. */
	max?: number;
	height?: number;
	className?: string;
	/** Accessible description of the chart. */
	label: string;
	/** Optional second series drawn as a dashed line (e.g. network TX). */
	secondary?: number[];
}) {
	const gradientId = useId();
	const top = max ?? Math.max(1, ...values, ...(secondary ?? []));
	const primary = buildPath(values, top, height);
	const second = secondary ? buildPath(secondary, top, height) : null;
	return (
		<svg
			aria-label={label}
			className={cn("block w-full overflow-visible", className)}
			preserveAspectRatio="none"
			role="img"
			style={{ height }}
			viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
		>
			<defs>
				<linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
					<stop offset="0%" stopColor="currentColor" stopOpacity="0.08" />
					<stop offset="100%" stopColor="currentColor" stopOpacity="0" />
				</linearGradient>
			</defs>
			<line
				stroke="currentColor"
				strokeOpacity="0.12"
				vectorEffect="non-scaling-stroke"
				x1="0"
				x2={VIEW_WIDTH}
				y1={height - 0.5}
				y2={height - 0.5}
			/>
			{primary.area ? (
				<>
					<path d={primary.area} fill={`url(#${gradientId})`} />
					<path
						d={primary.line}
						fill="none"
						stroke="currentColor"
						strokeLinejoin="round"
						strokeWidth="1.5"
						vectorEffect="non-scaling-stroke"
					/>
				</>
			) : null}
			{second?.line ? (
				<path
					d={second.line}
					fill="none"
					stroke="currentColor"
					strokeDasharray="3 3"
					strokeOpacity="0.6"
					strokeWidth="1.25"
					vectorEffect="non-scaling-stroke"
				/>
			) : null}
		</svg>
	);
}

/** Thin horizontal usage bar with tone by threshold. */
export function MeterBar({
	percent,
	className,
}: {
	percent: number;
	className?: string;
}) {
	const value = clampPercent(percent);
	// Red only when actually full (over quota); amber when nearly there.
	let tone = "bg-foreground";
	if (percent >= 100) {
		tone = "bg-destructive";
	} else if (percent >= 90) {
		tone = "bg-warning";
	}
	return (
		<div
			aria-valuemax={100}
			aria-valuemin={0}
			aria-valuenow={Math.round(value)}
			className={cn(
				"h-1 w-full overflow-hidden rounded-full bg-muted",
				className
			)}
			role="progressbar"
		>
			<div
				className={cn(
					"h-full rounded-full transition-[width] duration-500",
					tone
				)}
				style={{ width: `${value}%` }}
			/>
		</div>
	);
}

/** Path for a series with gaps: each run of non-null values is its own segment. */
export function buildGappedPath(
	values: readonly (number | null)[],
	max: number,
	height: number
): string {
	if (values.length === 0) {
		return "";
	}
	const safeMax = max > 0 ? max : 1;
	const step = values.length > 1 ? VIEW_WIDTH / (values.length - 1) : 0;
	const parts: string[] = [];
	let drawing = false;
	for (const [index, value] of values.entries()) {
		if (value === null) {
			drawing = false;
			continue;
		}
		const ratio = Math.min(1, Math.max(0, value / safeMax));
		const x = values.length > 1 ? index * step : VIEW_WIDTH / 2;
		const y = height - 1 - ratio * (height - 2);
		parts.push(`${drawing ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`);
		drawing = true;
	}
	return parts.join(" ");
}

/**
 * Metrics history chart (v4 F11), monochrome: the average as a solid
 * foreground line, the bucket maximum as a thin grey line behind it.
 */
export function HistoryChart({
	avg,
	max,
	top,
	height = 64,
	label,
	className,
}: {
	avg: readonly (number | null)[];
	max?: readonly (number | null)[];
	/** Y-axis maximum. */
	top: number;
	height?: number;
	label: string;
	className?: string;
}) {
	const avgPath = buildGappedPath(avg, top, height);
	const maxPath = max ? buildGappedPath(max, top, height) : "";
	return (
		<svg
			aria-label={label}
			className={cn("block w-full overflow-visible", className)}
			preserveAspectRatio="none"
			role="img"
			style={{ height }}
			viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
		>
			{[0.25, 0.5, 0.75].map((fraction) => (
				<line
					key={fraction}
					stroke="currentColor"
					strokeOpacity="0.06"
					vectorEffect="non-scaling-stroke"
					x1="0"
					x2={VIEW_WIDTH}
					y1={height * fraction}
					y2={height * fraction}
				/>
			))}
			<line
				stroke="currentColor"
				strokeOpacity="0.14"
				vectorEffect="non-scaling-stroke"
				x1="0"
				x2={VIEW_WIDTH}
				y1={height - 0.5}
				y2={height - 0.5}
			/>
			{maxPath ? (
				<path
					className="text-muted-foreground"
					d={maxPath}
					fill="none"
					stroke="currentColor"
					strokeOpacity="0.7"
					strokeWidth="1"
					vectorEffect="non-scaling-stroke"
				/>
			) : null}
			{avgPath ? (
				<path
					className="text-foreground"
					d={avgPath}
					fill="none"
					stroke="currentColor"
					strokeLinejoin="round"
					strokeWidth="1.5"
					vectorEffect="non-scaling-stroke"
				/>
			) : null}
		</svg>
	);
}
