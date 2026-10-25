import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	CrashIncident,
	type CrashIncidentFields,
} from "@alchemy/db/models/crash-incident.model";
import {
	GameServer,
	type GameServerDoc,
	type GameServerLastCrash,
} from "@alchemy/db/models/game-server.model";
import {
	CRASH_CONSOLE_TAIL_LINES,
	CRASH_DEDUP_WINDOW_MS,
	CRASH_REPORT_MAX_BYTES,
	type CrashIncidentDto,
	type CrashIncidentState,
	type CrashReport,
	crashReportPathFromLines,
	crashSignatureMatches,
	MAX_CRASH_INCIDENTS_PER_SERVER,
	matchCrashSignatures,
} from "@alchemy/shared/crashes";
import { GAMES } from "@alchemy/shared/games";
import type { Types } from "mongoose";

import {
	redactSecrets,
	scrubValues,
	secretVariableValues,
} from "../lib/redact";
import { buildRuntimeConfig } from "../lib/runtime-config";

/**
 * Crashes folded into one incident at which it becomes a `crash_loop`
 * (the agent gives up restarting at about the same count; the notifier's
 * `server.crash_loop` uses the same number).
 */
export const CRASH_LOOP_OCCURRENCES = 4;
/** Shorter generated values are not scrubbed from free text. */
const MIN_SECRET_CHARS = 4;
const LINE_BREAK = /\r?\n/;
const LEADING_DOT_SLASH = /^(?:\.\/)+/;

type IncidentLean = CrashIncidentFields;

/**
 * Secret values of a server to scrub from crash data: its secret variables
 * plus the generated fallbacks (RCON passwords derived from the platform
 * secret), longest first.
 */
export function crashSecretValues(
	server: GameServerDoc,
	secret: string | null | undefined
): string[] {
	const values = new Set(secretVariableValues(server));
	const secretKeys = (GAMES[server.gameId]?.variables ?? [])
		.filter((variable) => variable.type === "secret")
		.map((variable) => variable.key);
	try {
		const { env } = buildRuntimeConfig(server, { secret });
		for (const key of secretKeys) {
			const value = env[key];
			if (value && value.length >= MIN_SECRET_CHARS) {
				values.add(value);
			}
		}
	} catch {
		// A weak secret refuses the config; the variables above still apply.
	}
	return [...values].sort((a, b) => b.length - a.length);
}

/** Redact `key = secret` lines and the server's own secret values. */
export function redactCrashText(
	text: string,
	secrets: readonly string[]
): string {
	return scrubValues(redactSecrets(text), secrets);
}

/**
 * A crash report path relative to the data dir: `./crash-reports/x.txt`
 * and `<dataMountPath>/crash-reports/x.txt` both become
 * `crash-reports/x.txt`; other absolute paths are kept as reported.
 */
export function relativeCrashReportPath(
	path: string,
	dataMountPath: string | undefined
): string {
	const trimmed = path.trim();
	if (dataMountPath) {
		const root = dataMountPath.endsWith("/")
			? dataMountPath
			: `${dataMountPath}/`;
		if (trimmed.startsWith(root)) {
			return trimmed.slice(root.length);
		}
	}
	return trimmed.replace(LEADING_DOT_SLASH, "");
}

function sameSignatures(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) {
		return false;
	}
	const sortedB = [...b].sort();
	return [...a].sort().every((id, index) => id === sortedB[index]);
}

/**
 * The incident's latest crashes plus `now` that fall inside one
 * {@link CRASH_DEDUP_WINDOW_MS} sliding window ending at `now`, newest
 * last, at most {@link CRASH_LOOP_OCCURRENCES}. It is a crash loop when
 * the window is full: the agent gives up restarting, and the notifier
 * sends `server.crash_loop`, on the same rule.
 */
export function crashLoopWindow(
	previous: readonly (Date | string)[],
	now: Date
): Date[] {
	return [...previous.map((at) => new Date(at)), now]
		.filter((at) => now.getTime() - at.getTime() < CRASH_DEDUP_WINDOW_MS)
		.slice(-CRASH_LOOP_OCCURRENCES);
}

export interface CrashInput {
	/** Console lines before the crash (oldest first). */
	consoleLines: readonly string[];
	/** From the agent's `state` event (feature `crash-report`). */
	crashReport?: CrashReport | null;
	now?: Date;
	/** Platform secret of the generated-secret fallbacks (redaction). */
	secret?: string | null;
	server: GameServerDoc;
}

export interface RecordedCrash {
	/** The crash was folded into the previous incident. */
	folded: boolean;
	incident: IncidentLean;
}

/**
 * v7 P1: store a crash as an incident. A crash within
 * {@link CRASH_DEDUP_WINDOW_MS} of the previous incident's last crash with
 * the same signature set is folded into it (`occurrences` + 1; a
 * `crash_loop` once {@link CRASH_LOOP_OCCURRENCES} crashes fall inside one
 * window, see {@link crashLoopWindow}). Console tail and
 * crash report are redacted before they are stored. Keeps at most
 * `MAX_CRASH_INCIDENTS_PER_SERVER` per server and refreshes
 * `GameServer.lastCrash`.
 */
export async function recordCrashIncident(
	input: CrashInput
): Promise<RecordedCrash> {
	const { server } = input;
	const now = input.now ?? new Date();
	const serverId = server._id;
	const secrets = crashSecretValues(server, input.secret);
	const consoleTail = input.consoleLines
		.slice(-CRASH_CONSOLE_TAIL_LINES)
		.map((line) => redactCrashText(line, secrets));
	const crashReport: CrashReport | null = input.crashReport
		? {
				excerpt: redactCrashText(input.crashReport.excerpt, secrets).slice(
					0,
					CRASH_REPORT_MAX_BYTES
				),
				path: input.crashReport.path,
				truncated: input.crashReport.truncated,
			}
		: null;
	const signatureIds = matchCrashSignatures(
		[
			...consoleTail,
			...(crashReport ? crashReport.excerpt.split(LINE_BREAK) : []),
		],
		server.gameId
	);
	const announced = crashReportPathFromLines(consoleTail);
	const dataMountPath = GAMES[server.gameId]?.dataMountPath;
	const crashReportPath =
		crashReport?.path ??
		(announced ? relativeCrashReportPath(announced, dataMountPath) : null);

	const previous = await CrashIncident.findOne({ serverId })
		.sort({ at: -1 })
		.lean<IncidentLean>()
		.exec();
	let incident: IncidentLean | null = null;
	let folded = false;
	if (
		previous &&
		now.getTime() - new Date(previous.lastAt).getTime() <=
			CRASH_DEDUP_WINDOW_MS &&
		sameSignatures(previous.signatureIds, signatureIds)
	) {
		const recentAts = crashLoopWindow(
			previous.recentAts?.length ? previous.recentAts : [previous.lastAt],
			now
		);
		const state: CrashIncidentState =
			previous.state === "crash_loop" ||
			recentAts.length >= CRASH_LOOP_OCCURRENCES
				? "crash_loop"
				: "crashed";
		incident = await CrashIncident.findOneAndUpdate(
			{ _id: previous._id },
			{
				$inc: { occurrences: 1 },
				$set: {
					consoleTail,
					lastAt: now,
					recentAts,
					state,
					...(crashReport ? { crashReport } : {}),
					...(crashReportPath ? { crashReportPath } : {}),
				},
			},
			{ returnDocument: "after" }
		)
			.lean<IncidentLean>()
			.exec();
		folded = incident !== null;
	}
	if (!incident) {
		const created = await CrashIncident.create({
			at: now,
			consoleTail,
			crashReport,
			crashReportPath,
			lastAt: now,
			occurrences: 1,
			recentAts: [now],
			serverId,
			signatureIds,
			state: "crashed",
		});
		incident = created.toObject() as IncidentLean;
		await trimIncidents(serverId);
	}
	const lastCrash: GameServerLastCrash = {
		at: incident.at,
		id: incident._id.toString(),
		lastAt: incident.lastAt,
		signatureIds: incident.signatureIds,
		state: incident.state,
	};
	await GameServer.updateOne({ _id: serverId }, { $set: { lastCrash } }).exec();
	return { folded, incident };
}

/** Drop the oldest incidents beyond {@link MAX_CRASH_INCIDENTS_PER_SERVER}. */
async function trimIncidents(serverId: Types.ObjectId): Promise<void> {
	const stale = await CrashIncident.find({ serverId })
		.sort({ at: -1 })
		.skip(MAX_CRASH_INCIDENTS_PER_SERVER)
		.select({ _id: 1 })
		.lean()
		.exec();
	if (stale.length > 0) {
		await CrashIncident.deleteMany({
			_id: { $in: stale.map((entry) => entry._id) },
		}).exec();
	}
}

export function toCrashIncidentDto(incident: IncidentLean): CrashIncidentDto {
	return {
		at: new Date(incident.at).toISOString(),
		consoleTail: incident.consoleTail.slice(-CRASH_CONSOLE_TAIL_LINES),
		crashReport: incident.crashReport
			? {
					excerpt: incident.crashReport.excerpt,
					path: incident.crashReport.path,
					truncated: Boolean(incident.crashReport.truncated),
				}
			: null,
		crashReportPath: incident.crashReportPath ?? null,
		id: incident._id.toString(),
		lastAt: new Date(incident.lastAt).toISOString(),
		occurrences: incident.occurrences,
		serverId: incident.serverId.toString(),
		signatures: crashSignatureMatches(incident.signatureIds),
		state: incident.state,
	};
}

/** Incidents of a server, newest first. */
export async function listCrashIncidents(
	serverId: string
): Promise<CrashIncidentDto[]> {
	const incidents = await CrashIncident.find({ serverId: toObjectId(serverId) })
		.sort({ at: -1 })
		.limit(MAX_CRASH_INCIDENTS_PER_SERVER)
		.lean<IncidentLean[]>()
		.exec();
	return incidents.map(toCrashIncidentDto);
}

/** One incident of a server (null when unknown or of another server). */
export async function findCrashIncident(
	serverId: string,
	incidentId: string
): Promise<CrashIncidentDto | null> {
	if (!isObjectIdString(incidentId)) {
		return null;
	}
	const incident = await CrashIncident.findOne({
		_id: toObjectId(incidentId),
		serverId: toObjectId(serverId),
	})
		.lean<IncidentLean>()
		.exec();
	return incident ? toCrashIncidentDto(incident) : null;
}
