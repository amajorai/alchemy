/**
 * Pure parsers for the player list sources (F3): Minecraft `list` replies
 * (Java vanilla, Bukkit/Bedrock two-line form) and Source engine console
 * `status` output (TF2, CS:GO-style and CS2 formats). They are also the
 * line classifiers for {@link ConsoleBuffer.waitForLines} captures.
 */
import type { Player } from "@alchemy/shared/players";
import type { LineVerdict } from "./console";

// Section-sign color codes (§a, §l, …) and ANSI escape sequences.
const MC_COLOR = /§[0-9a-fk-orx]/gi;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** Vanilla: `There are 1 of a max of 20 players online: Steve (uuid), Alex`. */
const JAVA_LIST = /There are (\d+) of a max of (\d+) players online:(.*)$/;
/** Bukkit / Bedrock: `There are 1/20 players online:`; the names follow on the next line. */
const SLASH_LIST = /There are (\d+)\/(\d+) players online:?\s*$/;
/** `Name (01234567-89ab-cdef-0123-456789abcdef)` from `list uuids`. */
const NAME_WITH_UUID =
	/^(.+?)\s*\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)$/i;
/** Leading log prefixes: `[12:00:00] [Server thread/INFO]: `, `[2024-01-01 12:00:00:000 INFO] `. */
const LOG_PREFIX = /^(?:\[[^\]]*\]\s*)+:?\s*/;

/** Remove Minecraft color codes and ANSI escapes. */
export function stripFormatting(text: string): string {
	return text.replace(ANSI_ESCAPE, "").replace(MC_COLOR, "");
}

export function emptyPlayer(name: string): Player {
	return {
		durationSeconds: null,
		name,
		pingMs: null,
		score: null,
		steamId: null,
		userId: null,
		uuid: null,
	};
}

/** Parse `Steve (uuid), Alex` into players (names never contain commas). */
export function parseNameList(text: string): Player[] {
	const players: Player[] = [];
	for (const part of stripFormatting(text).split(",")) {
		const entry = part.trim();
		if (!entry) {
			continue;
		}
		const match = NAME_WITH_UUID.exec(entry);
		if (match?.[1] && match[2]) {
			players.push({
				...emptyPlayer(match[1].trim()),
				uuid: match[2].toLowerCase(),
			});
		} else {
			players.push(emptyPlayer(entry));
		}
	}
	return players;
}

export interface ListReply {
	max: number;
	online: number;
	players: Player[];
}

/**
 * Parse a Minecraft `list` / `list uuids` reply (console lines, or RCON
 * output split into lines). Handles the vanilla one-line form and the
 * Bukkit/Bedrock form whose names are on the following line. Returns null
 * when no list header is present.
 */
export function parseListReply(lines: readonly string[]): ListReply | null {
	for (let i = 0; i < lines.length; i += 1) {
		const line = stripFormatting(lines[i] ?? "");
		const java = JAVA_LIST.exec(line);
		if (java) {
			return {
				max: Number(java[2]),
				online: Number(java[1]),
				players: parseNameList(java[3] ?? ""),
			};
		}
		const slash = SLASH_LIST.exec(line);
		if (slash) {
			const online = Number(slash[1]);
			const next =
				online > 0 ? (lines[i + 1] ?? "").replace(LOG_PREFIX, "") : "";
			return {
				max: Number(slash[2]),
				online,
				players: parseNameList(next),
			};
		}
	}
	return null;
}

/** Capture classifier for a `list` reply (see {@link ConsoleBuffer.waitForLines}). */
export function listReplyVerdict(
	line: string,
	taken: readonly string[]
): LineVerdict {
	if (taken.length > 0) {
		// Names line of the two-line form.
		return "done";
	}
	const clean = stripFormatting(line);
	if (JAVA_LIST.test(clean)) {
		return "done";
	}
	const slash = SLASH_LIST.exec(clean);
	if (slash) {
		return Number(slash[1]) > 0 ? "take" : "done";
	}
	return "ignore";
}

// ---------------------------------------------------------------------------
// Source engine `status`
// ---------------------------------------------------------------------------

export interface StatusRow {
	bot: boolean;
	connectedSeconds: number | null;
	name: string;
	pingMs: number | null;
	steamId: string | null;
	userId: number;
}

export interface StatusReport {
	bots: number | null;
	humans: number | null;
	max: number | null;
	rows: StatusRow[];
}

/** CS:GO-style: `# 2 1 "Name" STEAM_1:0:123 05:32 45 0 active 1.2.3.4:27005`. */
const ROW_WITH_SLOT = /^#\s*(\d+)\s+\d+\s+"(.*)"\s+(\S+)\s*(.*)$/;
/** TF2: `#      3 "Name"        [U:1:12345678]      05:32       45    0 active 1.2.3.4:27005`. */
const ROW_TF2 = /^#\s*(\d+)\s+"(.*)"\s+(\S+)\s*(.*)$/;
/** CS2: `     2    05:32   45    0     active 786432 1.2.3.4:27005 'Name'`. */
const ROW_CS2 =
	/^\s*(\d+)\s+(BOT|\[NoChan\]|[\d:]+)\s+(\d+)\s+(\d+)\s+(\w+)\s+(\d+)\s*(\S*)\s+'(.*)'\s*$/;
const ROW_DETAILS = /^([\d:]+)\s+(\d+)\s+(\d+)\s+\w+/;
/** `players : 2 humans, 1 bots (24 max)`; CS:GO/CS2 print `(20/0 max)` / `(0/16 max)`. */
const COUNTS =
	/players\s*:\s*(\d+)\s+humans?,\s*(\d+)\s+bots?\s*\((?:(\d+)\/)?(\d+)\s+max\)/;
const STATUS_START = /^\s*(hostname\s*:|Server:\s|# userid|-+players-+)/;
const STATUS_KEY_VALUE = /^\s*[A-Za-z][A-Za-z/ ]{0,19}:/;
const STATUS_TABLE =
	/^\s*(loaded spawngroup|#|-{3,}|id\s+time|\d+\s+(BOT|\[NoChan\]|[\d:]+)\s)/;
const STATUS_END = /^#end\s*$/;
const CS2_PSEUDO_ID = 65_535;
const ACTIVE_STATES = new Set(["active", "spawning", "connected"]);

/** "05:32" / "1:05:32" -> seconds; null for anything else. */
export function parseDuration(text: string): number | null {
	const parts = text.split(":");
	if (parts.length < 2 || parts.length > 3) {
		return null;
	}
	let total = 0;
	for (const part of parts) {
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0) {
			return null;
		}
		total = total * 60 + value;
	}
	return total;
}

function legacyRow(
	userId: string,
	name: string,
	uniqueId: string,
	rest: string
): StatusRow {
	const bot = uniqueId === "BOT";
	const details = ROW_DETAILS.exec(rest.trim());
	return {
		bot,
		connectedSeconds: details?.[1] ? parseDuration(details[1]) : null,
		name,
		pingMs: details?.[2] ? Number(details[2]) : null,
		steamId: bot ? null : uniqueId,
		userId: Number(userId),
	};
}

function parseStatusRow(line: string): StatusRow | null {
	const slot = ROW_WITH_SLOT.exec(line);
	if (slot?.[1] && slot[2] !== undefined && slot[3]) {
		return legacyRow(slot[1], slot[2], slot[3], slot[4] ?? "");
	}
	const tf2 = ROW_TF2.exec(line);
	if (tf2?.[1] && tf2[2] !== undefined && tf2[3]) {
		return legacyRow(tf2[1], tf2[2], tf2[3], tf2[4] ?? "");
	}
	const cs2 = ROW_CS2.exec(line);
	if (cs2?.[1] && cs2[2] && cs2[3] && cs2[5] && cs2[8] !== undefined) {
		const userId = Number(cs2[1]);
		if (userId === CS2_PSEUDO_ID || !ACTIVE_STATES.has(cs2[5])) {
			return null;
		}
		const bot = cs2[2] === "BOT";
		return {
			bot,
			connectedSeconds: bot ? null : parseDuration(cs2[2]),
			name: cs2[8],
			pingMs: bot ? null : Number(cs2[3]),
			steamId: null,
			userId,
		};
	}
	return null;
}

/** Parse console `status` output (TF2, CS:GO-style or CS2). */
export function parseStatus(lines: readonly string[]): StatusReport {
	const report: StatusReport = {
		bots: null,
		humans: null,
		max: null,
		rows: [],
	};
	for (const raw of lines) {
		const line = stripFormatting(raw);
		const counts = COUNTS.exec(line);
		if (counts) {
			report.humans = Number(counts[1]);
			report.bots = Number(counts[2]);
			report.max = Math.max(Number(counts[3] ?? 0), Number(counts[4]));
			continue;
		}
		const row = parseStatusRow(line);
		if (row) {
			report.rows.push(row);
		}
	}
	return report;
}

/** Capture classifier for a `status` reply. */
export function statusReplyVerdict(
	line: string,
	taken: readonly string[]
): LineVerdict {
	const clean = stripFormatting(line);
	if (taken.length === 0) {
		return STATUS_START.test(clean) ? "take" : "ignore";
	}
	if (STATUS_END.test(clean)) {
		return "done";
	}
	if (
		clean.trim() === "" ||
		STATUS_KEY_VALUE.test(clean) ||
		STATUS_TABLE.test(clean) ||
		ROW_CS2.test(clean)
	) {
		return "take";
	}
	return "ignore";
}

/**
 * Fill `userId` / `steamId` / `pingMs` of A2S players from `status` rows
 * (matched by name) and drop players that `status` reports as bots.
 */
export function mergeStatusRows(
	players: readonly Player[],
	rows: readonly StatusRow[]
): Player[] {
	const byName = new Map<string, StatusRow>();
	for (const row of rows) {
		byName.set(row.name, row);
	}
	const merged: Player[] = [];
	for (const player of players) {
		const row = byName.get(player.name);
		if (row?.bot) {
			continue;
		}
		merged.push(
			row
				? {
						...player,
						pingMs: row.pingMs ?? player.pingMs,
						steamId: row.steamId,
						userId: row.userId,
					}
				: player
		);
	}
	return merged;
}

/** Players from `status` rows alone (when A2S is unavailable). */
export function playersFromStatus(rows: readonly StatusRow[]): Player[] {
	return rows
		.filter((row) => !row.bot)
		.map((row) => ({
			...emptyPlayer(row.name),
			durationSeconds: row.connectedSeconds,
			pingMs: row.pingMs,
			steamId: row.steamId,
			userId: row.userId,
		}));
}
