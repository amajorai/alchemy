import { formatCents } from "@alchemy/shared/plans";

const TRAILING_ZEROS = /0+$/;

/** Hours in an average month, used for usage-billing estimates. */
export const HOURS_PER_MONTH = 730;

/**
 * Format a (possibly sub-cent) hourly price, e.g. 1.2 -> "$0.012", 0.35 -> "$0.0035".
 * `formatCents` rounds to whole cents, which would show "$0.00" for these.
 */
export function formatRate(cents: number): string {
	if (cents >= 100 || Number.isInteger(cents)) {
		return formatCents(cents);
	}
	const dollars = (cents / 100).toFixed(5).replace(TRAILING_ZEROS, "");
	const [whole, fraction = ""] = dollars.split(".");
	return `$${whole}.${fraction.padEnd(2, "0")}`;
}

export function formatMemory(mb: number): string {
	return mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${mb} MB`;
}

export function formatRelativeTime(
	iso: string | null,
	now = Date.now()
): string {
	if (!iso) {
		return "never";
	}
	const diff = Math.round((new Date(iso).getTime() - now) / 1000);
	const abs = Math.abs(diff);
	const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
	if (abs < 60) {
		return rtf.format(diff, "second");
	}
	if (abs < 3600) {
		return rtf.format(Math.round(diff / 60), "minute");
	}
	if (abs < 86_400) {
		return rtf.format(Math.round(diff / 3600), "hour");
	}
	return rtf.format(Math.round(diff / 86_400), "day");
}
