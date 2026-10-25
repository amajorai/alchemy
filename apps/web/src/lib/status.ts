import type { CatalogFeatures } from "@alchemy/shared/api";
import {
	type ComponentStatus,
	PLATFORM_STATUS_CACHE_SECONDS,
	type PlatformStatusDto,
	STATUS_HISTORY_DAYS,
	type UptimeDay,
} from "@alchemy/shared/observability";

/**
 * View model of the public platform status page (v6 L12/M16) and the
 * "Status" links. Pure, so the page and its tests share it.
 */

/** In-app status page. */
export const STATUS_PATH = "/status";

export const STATUS_LABELS: Record<ComponentStatus, string> = {
	degraded: "Degraded performance",
	operational: "Operational",
	outage: "Outage",
};

const BANNER_TITLES: Record<ComponentStatus, string> = {
	degraded: "Some systems are degraded",
	operational: "All systems operational",
	outage: "Major outage",
};

/** Bar tone for a history day; `none` when nothing was recorded. */
export type UptimeTone = ComponentStatus | "none";

export interface UptimeBar {
	date: string;
	label: string;
	tone: UptimeTone;
}

/** A history day that was not fully operational. */
export type IncidentBar = UptimeBar & { tone: "degraded" | "outage" };

export interface StatusViewModel {
	banner: { title: string; tone: ComponentStatus };
	checkedAt: string;
	components: {
		id: string;
		label: string;
		status: ComponentStatus;
		statusLabel: string;
	}[];
	/** Exactly `STATUS_HISTORY_DAYS` bars, oldest first; null without history. */
	history: UptimeBar[] | null;
	/**
	 * Degraded and outage days from `history`, newest first, so the page can
	 * list them as text (the bar's colours alone are not accessible).
	 */
	incidents: IncidentBar[];
	/** Mean uptime over the recorded days ("99.98%"), null without samples. */
	uptimeLabel: string | null;
}

const DAY_MS = 86_400_000;

function isoDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

function dayTone(day: UptimeDay | undefined): UptimeTone {
	if (!day || day.uptimePct === null) {
		return "none";
	}
	if (day.worst) {
		return day.worst;
	}
	return day.uptimePct >= 100 ? "operational" : "degraded";
}

/** "99.98%" with up to two decimals, never rounding below 100 up to it. */
export function formatUptime(pct: number): string {
	const floored = Math.floor(pct * 100) / 100;
	return `${floored.toFixed(floored === 100 ? 0 : 2)}%`;
}

function barLabel(date: string, day: UptimeDay | undefined): string {
	if (!day || day.uptimePct === null) {
		return `${date}: no data`;
	}
	const worst =
		day.worst && day.worst !== "operational"
			? `, ${STATUS_LABELS[day.worst].toLowerCase()}`
			: "";
	return `${date}: ${formatUptime(day.uptimePct)} uptime${worst}`;
}

/**
 * The last `days` UTC days ending at `checkedAt`, filled from `history`
 * (missing days render as "no data").
 */
export function uptimeBars(
	history: readonly UptimeDay[],
	checkedAt: string,
	days = STATUS_HISTORY_DAYS
): UptimeBar[] {
	const byDate = new Map(history.map((day) => [day.date, day]));
	const end = Date.parse(checkedAt);
	const last = Number.isNaN(end) ? Date.now() : end;
	const bars: UptimeBar[] = [];
	for (let offset = days - 1; offset >= 0; offset -= 1) {
		const date = isoDay(last - offset * DAY_MS);
		const day = byDate.get(date);
		bars.push({ date, label: barLabel(date, day), tone: dayTone(day) });
	}
	return bars;
}

function isIncident(bar: UptimeBar): bar is IncidentBar {
	return bar.tone === "degraded" || bar.tone === "outage";
}

/** The non-operational days, newest first. */
export function incidentBars(bars: readonly UptimeBar[]): IncidentBar[] {
	return bars.filter(isIncident).reverse();
}

/** Mean of the days that have samples. */
export function meanUptime(history: readonly UptimeDay[]): number | null {
	const values = history
		.map((day) => day.uptimePct)
		.filter((pct): pct is number => pct !== null);
	if (values.length === 0) {
		return null;
	}
	return values.reduce((sum, pct) => sum + pct, 0) / values.length;
}

export function statusViewModel(dto: PlatformStatusDto): StatusViewModel {
	const mean = dto.history ? meanUptime(dto.history) : null;
	const history =
		dto.history && dto.history.length > 0
			? uptimeBars(dto.history, dto.checkedAt)
			: null;
	return {
		banner: { title: BANNER_TITLES[dto.status], tone: dto.status },
		checkedAt: dto.checkedAt,
		components: dto.components.map((component) => ({
			id: component.id,
			label: component.label,
			status: component.status,
			statusLabel: STATUS_LABELS[component.status],
		})),
		history,
		incidents: history ? incidentBars(history) : [],
		uptimeLabel: mean === null ? null : formatUptime(mean),
	};
}

/**
 * Where "Status" links go: an external status page from the catalog
 * (`STATUS_PAGE_URL`) wins; otherwise the in-app `/status` page.
 */
export function statusPageLink(
	features: Pick<CatalogFeatures, "statusPageUrl"> | null | undefined
): { external: boolean; href: string } {
	const url = features?.statusPageUrl?.trim();
	return url
		? { external: true, href: url }
		: { external: false, href: STATUS_PATH };
}

/** Seconds the `/status` page is cached (matches the API's cache). */
export const STATUS_REVALIDATE_SECONDS = PLATFORM_STATUS_CACHE_SECONDS;
