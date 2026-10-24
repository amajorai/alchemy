import { type FileHandle, open, statfs } from "node:fs/promises";
import {
	ARCHIVE_FREE_DISK_RATIO,
	ARCHIVE_MAX_ENTRIES,
	ARCHIVE_MAX_UNCOMPRESSED_BYTES,
} from "@alchemy/shared/protocol";
import type { ArchiveKind } from "./archive";
import { AgentError } from "./errors";
import { dropsTo, spawnIdentity } from "./owned";
import type { Owner } from "./owner";
import { readLines } from "./util";

/**
 * Zip-bomb guard (F7d): before `fs.extract`, total the uncompressed size and
 * the entry count of an archive and refuse it when it would not fit.
 *
 * - zip: the central directory is read directly (EOCD, ZIP64 locator and
 *   record, per-entry ZIP64 extra fields), so `unzip` output formats do not
 *   matter and a lying entry count is caught before anything is read.
 * - tar (any compression GNU tar auto-detects): `tar -tvf` is streamed and
 *   its size column summed; the listing is killed as soon as a limit is hit.
 */

export interface ArchiveTotals {
	entries: number;
	uncompressedBytes: number;
}

export interface ArchiveLimits {
	maxBytes: number;
	maxEntries: number;
}

const EOCD_SIGNATURE = 0x06_05_4b_50;
const ZIP64_LOCATOR_SIGNATURE = 0x07_06_4b_50;
const ZIP64_EOCD_SIGNATURE = 0x06_06_4b_50;
const CENTRAL_HEADER_SIGNATURE = 0x02_01_4b_50;
const EOCD_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_BYTES = 56;
const CENTRAL_HEADER_BYTES = 46;
const MAX_COMMENT_BYTES = 0xff_ff;
const ZIP64_EXTRA_ID = 0x00_01;
const U16_MAX = 0xff_ff;
const U32_MAX = 0xff_ff_ff_ff;
const READ_CHUNK_BYTES = 1024 * 1024;
const TAR_TIMEOUT_MS = 60 * 60 * 1000;
const WHITESPACE = /\s+/;
const DIGITS = /^\d+$/;

function tooLarge(message: string): AgentError {
	return new AgentError("too_large", message);
}

function notZip(reason: string): AgentError {
	return new AgentError(
		"invalid_params",
		`Not a readable zip archive: ${reason}`
	);
}

function checkLimits(totals: ArchiveTotals, limits: ArchiveLimits): void {
	if (totals.entries > limits.maxEntries) {
		throw tooLarge(
			`Archive has more than ${limits.maxEntries.toLocaleString("en-US")} entries`
		);
	}
	if (totals.uncompressedBytes > limits.maxBytes) {
		throw tooLarge(
			`Archive expands to more than ${formatBytes(limits.maxBytes)} (not enough free disk space or over the 50 GiB limit)`
		);
	}
}

export function formatBytes(bytes: number): string {
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

async function readAt(
	handle: FileHandle,
	position: number,
	length: number
): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			length - offset,
			position + offset
		);
		if (bytesRead === 0) {
			break;
		}
		offset += bytesRead;
	}
	return buffer.subarray(0, offset);
}

interface CentralDirectory {
	entries: number;
	offset: number;
	size: number;
}

async function hasCentralHeaderAt(
	handle: FileHandle,
	position: number,
	fileSize: number
): Promise<boolean> {
	if (position < 0 || position + 4 > fileSize) {
		return false;
	}
	const bytes = await readAt(handle, position, 4);
	return (
		bytes.length === 4 && bytes.readUInt32LE(0) === CENTRAL_HEADER_SIGNATURE
	);
}

/** Locate the central directory from the (ZIP64) end of central directory record. */
async function findCentralDirectory(
	handle: FileHandle,
	fileSize: number
): Promise<CentralDirectory> {
	if (fileSize < EOCD_BYTES) {
		throw notZip("file is too small");
	}
	const tailLength = Math.min(fileSize, EOCD_BYTES + MAX_COMMENT_BYTES);
	const tailStart = fileSize - tailLength;
	const tail = await readAt(handle, tailStart, tailLength);
	let eocd = -1;
	for (let i = tail.length - EOCD_BYTES; i >= 0; i -= 1) {
		if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
			eocd = i;
			break;
		}
	}
	if (eocd === -1) {
		throw notZip("end of central directory not found");
	}
	let entries = tail.readUInt16LE(eocd + 10);
	let size = tail.readUInt32LE(eocd + 12);
	let offset = tail.readUInt32LE(eocd + 16);
	const needsZip64 =
		entries === U16_MAX || size === U32_MAX || offset === U32_MAX;
	const eocdAt = tailStart + eocd;
	let directoryEnd = eocdAt;
	const locatorAt = eocdAt - ZIP64_LOCATOR_BYTES;
	if (locatorAt >= 0) {
		const locator = await readAt(handle, locatorAt, ZIP64_LOCATOR_BYTES);
		if (
			locator.length === ZIP64_LOCATOR_BYTES &&
			locator.readUInt32LE(0) === ZIP64_LOCATOR_SIGNATURE
		) {
			const recordAt = Number(locator.readBigUInt64LE(8));
			const record = await readAt(handle, recordAt, ZIP64_EOCD_BYTES);
			if (
				record.length !== ZIP64_EOCD_BYTES ||
				record.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE
			) {
				throw notZip("invalid ZIP64 end of central directory");
			}
			entries = Number(record.readBigUInt64LE(32));
			size = Number(record.readBigUInt64LE(40));
			offset = Number(record.readBigUInt64LE(48));
			directoryEnd = recordAt;
		} else if (needsZip64) {
			throw notZip("missing ZIP64 end of central directory");
		}
	} else if (needsZip64) {
		throw notZip("missing ZIP64 end of central directory");
	}
	// Self-extracting archives (data prepended) store offsets relative to
	// the zip start; the directory still ends right before the EOCD record.
	const derived = directoryEnd - size;
	if (
		derived >= 0 &&
		derived !== offset &&
		!(await hasCentralHeaderAt(handle, offset, fileSize)) &&
		(await hasCentralHeaderAt(handle, derived, fileSize))
	) {
		offset = derived;
	}
	if (offset + size > fileSize) {
		throw notZip("central directory is outside the file");
	}
	return { entries, offset, size };
}

/** The real uncompressed size of an entry, reading its ZIP64 extra field when needed. */
function entryUncompressedSize(
	header: Buffer,
	at: number,
	nameLength: number,
	extraLength: number
): number {
	const size = header.readUInt32LE(at + 24);
	if (size !== U32_MAX) {
		return size;
	}
	let extra = at + CENTRAL_HEADER_BYTES + nameLength;
	const extraEnd = extra + extraLength;
	while (extra + 4 <= extraEnd) {
		const id = header.readUInt16LE(extra);
		const length = header.readUInt16LE(extra + 2);
		if (id === ZIP64_EXTRA_ID && length >= 8) {
			// The uncompressed size is the first ZIP64 field when it overflowed.
			return Number(header.readBigUInt64LE(extra + 4));
		}
		extra += 4 + length;
	}
	return size;
}

const OWNER_READ = 0o400;
const GROUP_READ = 0o040;
const OTHER_READ = 0o004;

/**
 * Whether `owner` may read a file with these attributes (mode bits only).
 * Checked on the opened descriptor, so a path swapped after the open cannot
 * change the answer (v3 H3).
 */
export function ownerMayRead(
	st: { gid: number; mode: number; uid: number },
	owner: Owner
): boolean {
	let bit = OTHER_READ;
	if (st.uid === owner.uid) {
		bit = OWNER_READ;
	} else if (st.gid === owner.gid) {
		bit = GROUP_READ;
	}
	// biome-ignore lint/suspicious/noBitwiseOperators: file mode bits
	return (st.mode & bit) !== 0;
}

/** Open a zip for scanning; refuses files `owner` could not read itself. */
async function openZip(
	path: string,
	owner: Owner | null
): Promise<{ fileSize: number; handle: FileHandle }> {
	const handle = await open(path, "r");
	try {
		const st = await handle.stat();
		if (!st.isFile()) {
			throw notZip("not a regular file");
		}
		if (dropsTo(owner) && !ownerMayRead(st, owner)) {
			throw new AgentError("invalid_path", "Permission denied");
		}
		return { fileSize: st.size, handle };
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/**
 * Sum the central directory of a zip file (pure TS, streaming reads). The
 * agent opens the file itself; when it would read on behalf of `owner`
 * (agent is root), the opened file must be one the owner can read.
 */
export async function scanZip(
	path: string,
	limits: ArchiveLimits,
	owner: Owner | null = null
): Promise<ArchiveTotals> {
	const { fileSize, handle } = await openZip(path, owner);
	try {
		const directory = await findCentralDirectory(handle, fileSize);
		// The claimed count alone can reject a bomb before reading anything.
		checkLimits({ entries: directory.entries, uncompressedBytes: 0 }, limits);
		const totals: ArchiveTotals = { entries: 0, uncompressedBytes: 0 };
		const end = directory.offset + directory.size;
		let position = directory.offset;
		let buffer = Buffer.alloc(0);
		let at = 0;
		while (true) {
			if (buffer.length - at < CENTRAL_HEADER_BYTES) {
				if (position >= end) {
					break;
				}
				const chunk = await readAt(
					handle,
					position,
					Math.min(READ_CHUNK_BYTES, end - position)
				);
				if (chunk.length === 0) {
					break;
				}
				position += chunk.length;
				buffer = Buffer.concat([buffer.subarray(at), chunk]);
				at = 0;
				continue;
			}
			if (buffer.readUInt32LE(at) !== CENTRAL_HEADER_SIGNATURE) {
				break;
			}
			const nameLength = buffer.readUInt16LE(at + 28);
			const extraLength = buffer.readUInt16LE(at + 30);
			const commentLength = buffer.readUInt16LE(at + 32);
			const recordLength =
				CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength;
			if (buffer.length - at < recordLength) {
				if (position >= end) {
					throw notZip("truncated central directory");
				}
				const chunk = await readAt(
					handle,
					position,
					Math.min(Math.max(READ_CHUNK_BYTES, recordLength), end - position)
				);
				position += chunk.length;
				buffer = Buffer.concat([buffer.subarray(at), chunk]);
				at = 0;
				continue;
			}
			totals.entries += 1;
			totals.uncompressedBytes += entryUncompressedSize(
				buffer,
				at,
				nameLength,
				extraLength
			);
			checkLimits(totals, limits);
			at += recordLength;
		}
		if (totals.entries === 0 && directory.entries > 0) {
			throw notZip("central directory is unreadable");
		}
		return totals;
	} finally {
		await handle.close();
	}
}

/**
 * Parse one GNU `tar -tv` line (`-rw-r--r-- user/group 1234 2024-01-01 12:00 name`).
 * Device entries (`8,1`) and unparsable lines count as 0 bytes.
 */
export function parseTarListingSize(line: string): number {
	const size = line.trim().split(WHITESPACE)[2] ?? "";
	return DIGITS.test(size) ? Number(size) : 0;
}

/**
 * Stream `tar -tvf` (as `owner` when the agent is root) and sum the sizes,
 * stopping at the first exceeded limit.
 */
export async function scanTar(
	path: string,
	limits: ArchiveLimits,
	owner: Owner | null = null
): Promise<ArchiveTotals> {
	const proc = Bun.spawn(["tar", "-tvf", path], {
		...spawnIdentity(owner),
		env: { LC_ALL: "C", PATH: process.env.PATH ?? "/usr/bin:/bin" },
		stderr: "pipe",
		stdin: "ignore",
		stdout: "pipe",
	});
	const timer = setTimeout(() => proc.kill("SIGKILL"), TAR_TIMEOUT_MS);
	const totals: ArchiveTotals = { entries: 0, uncompressedBytes: 0 };
	let exceeded: AgentError | null = null;
	try {
		const stderr = new Response(proc.stderr).text();
		await readLines(proc.stdout, (line) => {
			if (exceeded || line.trim() === "") {
				return;
			}
			totals.entries += 1;
			totals.uncompressedBytes += parseTarListingSize(line);
			try {
				checkLimits(totals, limits);
			} catch (error) {
				exceeded = error as AgentError;
				proc.kill("SIGKILL");
			}
		});
		const code = await proc.exited;
		if (exceeded) {
			throw exceeded;
		}
		if (code !== 0) {
			const message = (await stderr).trim().split("\n").at(-1) ?? "";
			throw new AgentError(
				"invalid_params",
				`Not a readable tar archive: ${message || `exit ${code}`}`
			);
		}
		return totals;
	} finally {
		clearTimeout(timer);
	}
}

/** Free bytes for unprivileged writers on the filesystem holding `path`. */
export async function freeBytes(path: string): Promise<number> {
	const st = await statfs(path);
	return st.bavail * st.bsize;
}

/** Limits for extracting into `destination` (protocol constants + free disk). */
export async function extractLimits(
	destination: string
): Promise<ArchiveLimits> {
	const free = await freeBytes(destination).catch(
		() => Number.POSITIVE_INFINITY
	);
	return {
		maxBytes: Math.min(
			ARCHIVE_MAX_UNCOMPRESSED_BYTES,
			Math.floor(free * ARCHIVE_FREE_DISK_RATIO)
		),
		maxEntries: ARCHIVE_MAX_ENTRIES,
	};
}

/** Throw `too_large` when the archive would not fit (see the module comment). */
export async function assertArchiveFits(
	path: string,
	kind: ArchiveKind,
	limits: ArchiveLimits,
	owner: Owner | null = null
): Promise<ArchiveTotals> {
	return kind === "zip"
		? await scanZip(path, limits, owner)
		: await scanTar(path, limits, owner);
}
