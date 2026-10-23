import { isCronSyntax } from "@alchemy/shared/schedules";

/**
 * Client-side helpers for 5-field cron expressions (F2). The control plane
 * computes the real next run time (croner); these only produce presets and
 * a human readable summary for the common shapes.
 */

export interface CronPreset {
	cron: string;
	label: string;
}

export const CRON_PRESETS: readonly CronPreset[] = [
	{ cron: "*/30 * * * *", label: "Every 30 minutes" },
	{ cron: "0 * * * *", label: "Every hour" },
	{ cron: "0 */6 * * *", label: "Every 6 hours" },
	{ cron: "0 4 * * *", label: "Every day at 04:00" },
	{ cron: "0 4 * * 1", label: "Every Monday at 04:00" },
	{ cron: "0 4 * * 1-5", label: "Every weekday at 04:00" },
	{ cron: "0 4 * * 0,6", label: "Every weekend day at 04:00" },
	{ cron: "0 4 1 * *", label: "On day 1 of every month at 04:00" },
];

const WHITESPACE = /\s+/;
const NUMBER = /^\d+$/;
const STEP = /^\*\/(\d+)$/;

const DAY_NAMES = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
];
const DAY_ALIASES: Record<string, number> = {
	FRI: 5,
	MON: 1,
	SAT: 6,
	SUN: 0,
	THU: 4,
	TUE: 2,
	WED: 3,
};
const MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

function intIn(field: string, min: number, max: number): number | null {
	if (!NUMBER.test(field)) {
		return null;
	}
	const value = Number(field);
	return value >= min && value <= max ? value : null;
}

function dayIndex(field: string): number | null {
	const alias = DAY_ALIASES[field.toUpperCase()];
	if (alias !== undefined) {
		return alias;
	}
	const value = intIn(field, 0, 7);
	return value === null ? null : value % 7;
}

/** "Monday", "weekday", "Monday, Friday" … or null for shapes we don't describe. */
function describeDays(field: string): string | null {
	if (field === "*") {
		return "day";
	}
	if (field === "1-5" || field.toUpperCase() === "MON-FRI") {
		return "weekday";
	}
	const parts = field.split(",");
	const days: number[] = [];
	for (const part of parts) {
		const day = dayIndex(part);
		if (day === null) {
			return null;
		}
		days.push(day);
	}
	const unique = [...new Set(days)].sort((a, b) => a - b);
	if (unique.length === 2 && unique[0] === 0 && unique[1] === 6) {
		return "weekend day";
	}
	return unique.map((day) => DAY_NAMES[day]).join(", ");
}

function describeTime(minute: number, hourField: string): string | null {
	const hour = intIn(hourField, 0, 23);
	if (hour !== null) {
		return `at ${pad(hour)}:${pad(minute)}`;
	}
	const hours = hourField.split(",").map((h) => intIn(h, 0, 23));
	if (hours.length > 1 && hours.every((h) => h !== null)) {
		return `at ${(hours as number[]).map((h) => `${pad(h)}:${pad(minute)}`).join(", ")}`;
	}
	return null;
}

function describeIntraDay(
	minuteField: string,
	hourField: string
): string | null {
	const minuteStep = STEP.exec(minuteField);
	if (minuteStep && hourField === "*") {
		const n = Number(minuteStep[1]);
		return n === 1 ? "Every minute" : `Every ${n} minutes`;
	}
	const minute = intIn(minuteField, 0, 59);
	if (minute === null) {
		return null;
	}
	if (hourField === "*") {
		return minute === 0 ? "Every hour" : `Every hour at :${pad(minute)}`;
	}
	const hourStep = STEP.exec(hourField);
	if (hourStep) {
		const n = Number(hourStep[1]);
		const every = n === 1 ? "Every hour" : `Every ${n} hours`;
		return minute === 0 ? every : `${every} at :${pad(minute)}`;
	}
	return null;
}

/**
 * Human summary of a cron expression ("Every day at 04:00", "Every Monday
 * at 03:30", "Every 6 hours") or null when the shape is not one we can
 * describe reliably; callers then show the raw expression.
 */
export function describeCron(expression: string): string | null {
	if (!isCronSyntax(expression)) {
		return null;
	}
	const [minuteField, hourField, domField, monthField, dowField] = expression
		.trim()
		.split(WHITESPACE) as [string, string, string, string, string];

	const intraDay = describeIntraDay(minuteField, hourField);
	if (intraDay) {
		return domField === "*" && monthField === "*" && dowField === "*"
			? intraDay
			: null;
	}

	const minute = intIn(minuteField, 0, 59);
	if (minute === null) {
		return null;
	}
	const time = describeTime(minute, hourField);
	if (!time) {
		return null;
	}

	if (domField === "*" && monthField === "*") {
		const days = describeDays(dowField);
		return days ? `Every ${days} ${time}` : null;
	}
	if (dowField !== "*") {
		return null;
	}
	const dom = intIn(domField, 1, 31);
	if (dom === null) {
		return null;
	}
	if (monthField === "*") {
		return `On day ${dom} of every month ${time}`;
	}
	const month = intIn(monthField, 1, 12);
	return month === null
		? null
		: `Every ${MONTH_NAMES[month - 1]} ${dom} ${time}`;
}

/** The preset matching an expression exactly (whitespace-insensitive), if any. */
export function presetFor(expression: string): CronPreset | null {
	const normalized = expression.trim().split(WHITESPACE).join(" ");
	return CRON_PRESETS.find((preset) => preset.cron === normalized) ?? null;
}

/** Format an instant in a time zone ("Mon, Oct 26, 04:00 CET"). */
export function formatInZone(iso: string | null, timeZone: string): string {
	if (!iso) {
		return "—";
	}
	try {
		return new Intl.DateTimeFormat("en", {
			day: "numeric",
			hour: "2-digit",
			hourCycle: "h23",
			minute: "2-digit",
			month: "short",
			timeZone,
			timeZoneName: "short",
			weekday: "short",
		}).format(new Date(iso));
	} catch {
		return new Date(iso).toISOString();
	}
}

/** The browser's IANA zone (falls back to UTC). */
export function browserTimeZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

/** Every IANA zone the runtime knows (always including UTC and `current`). */
export function timeZoneOptions(current?: string): string[] {
	let zones: string[] = [];
	try {
		zones =
			(
				Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
			).supportedValuesOf?.("timeZone") ?? [];
	} catch {
		zones = [];
	}
	const set = new Set(["UTC", ...zones]);
	if (current) {
		set.add(current);
	}
	return [...set].sort((a, b) => {
		if (a === "UTC") {
			return -1;
		}
		if (b === "UTC") {
			return 1;
		}
		return a.localeCompare(b);
	});
}
