import { realpath } from "node:fs/promises";
import {
	CRASH_REPORT_DIRS,
	CRASH_REPORT_FILE_PATTERN,
	CRASH_REPORT_MAX_AGE_MS,
	CRASH_REPORT_MAX_BYTES,
	type CrashReport,
} from "@alchemy/shared/crashes";
import { createLogger } from "./log";
import { type OwnedCrashReport, runFsRead } from "./owned";
import type { Owner } from "./owner";
import { withTimeout } from "./util";

const log = createLogger("crash-report");
const STATEFUL_FLAGS = /[gy]/g;

/** The `state` event is never held longer than this for a crash report. */
export const CRASH_REPORT_TIMEOUT_MS = 2000;

export interface CrashReportOptions {
	dataDir: string;
	/** Defaults to `Date.now()`. */
	now?: number;
	owner: Owner | null;
	/** Defaults to {@link CRASH_REPORT_TIMEOUT_MS}. */
	timeoutMs?: number;
}

/**
 * v7 P1 (feature `crash-report`): the newest crash report in
 * {@link CRASH_REPORT_DIRS} named like {@link CRASH_REPORT_FILE_PATTERN}
 * and modified within {@link CRASH_REPORT_MAX_AGE_MS}, read as the game's
 * file owner (owned reads) without following symlinks, at most
 * {@link CRASH_REPORT_MAX_BYTES} from its head. Resolves to null when
 * there is none, on any error, and after `timeoutMs`: a crash report never
 * delays the `state` event for long, and never drops it.
 */
export async function findCrashReport(
	options: CrashReportOptions
): Promise<CrashReport | null> {
	const lookup = (async () => {
		const root = await realpath(options.dataDir);
		return await runFsRead<OwnedCrashReport | null>(options.owner, {
			dirs: [...CRASH_REPORT_DIRS],
			flags: CRASH_REPORT_FILE_PATTERN.flags.replace(STATEFUL_FLAGS, ""),
			maxBytes: CRASH_REPORT_MAX_BYTES,
			notBefore: (options.now ?? Date.now()) - CRASH_REPORT_MAX_AGE_MS,
			op: "crashReport",
			pattern: CRASH_REPORT_FILE_PATTERN.source,
			root,
		});
	})().catch((error: unknown) => {
		log.warn("could not read the crash report", error);
		return null;
	});
	const report = await withTimeout(
		lookup,
		options.timeoutMs ?? CRASH_REPORT_TIMEOUT_MS
	);
	if (report === undefined) {
		log.warn("crash report lookup timed out");
		return null;
	}
	return report;
}
