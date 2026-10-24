import { gunzipSync } from "node:zlib";

/**
 * Minimal, bounded NBT reader (Minecraft's binary tag format), enough to
 * read the seed out of a `level.dat` (v4 F8). Java files are gzip
 * compressed big-endian NBT; Bedrock files carry an 8-byte header followed
 * by uncompressed little-endian NBT. Untrusted input: sizes, depth and
 * element counts are capped, and any malformed input yields `null`.
 */

export type NbtValue =
	| number
	| bigint
	| string
	| Uint8Array
	| NbtValue[]
	| { [key: string]: NbtValue };

const TAG_END = 0;
const TAG_BYTE = 1;
const TAG_SHORT = 2;
const TAG_INT = 3;
const TAG_LONG = 4;
const TAG_FLOAT = 5;
const TAG_DOUBLE = 6;
const TAG_BYTE_ARRAY = 7;
const TAG_STRING = 8;
const TAG_LIST = 9;
const TAG_COMPOUND = 10;
const TAG_INT_ARRAY = 11;
const TAG_LONG_ARRAY = 12;

/** Max nesting of lists/compounds. */
const MAX_DEPTH = 64;
/** Max elements across all lists/arrays/compounds of one file. */
const MAX_ELEMENTS = 2_000_000;
/** Max decompressed size of a level.dat. */
export const NBT_MAX_INFLATED_BYTES = 16 * 1024 * 1024;
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const BEDROCK_HEADER_BYTES = 8;

class NbtReader {
	private offset = 0;
	private elements = 0;
	private readonly view: DataView;
	private readonly bytes: Uint8Array;
	private readonly little: boolean;
	private readonly decoder = new TextDecoder();

	constructor(bytes: Uint8Array, littleEndian: boolean) {
		this.bytes = bytes;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.little = littleEndian;
	}

	private need(count: number): void {
		if (count < 0 || this.offset + count > this.bytes.byteLength) {
			throw new RangeError("truncated NBT");
		}
	}

	private count(n: number): void {
		this.elements += n;
		if (this.elements > MAX_ELEMENTS) {
			throw new RangeError("NBT has too many elements");
		}
	}

	u8(): number {
		this.need(1);
		const value = this.view.getUint8(this.offset);
		this.offset += 1;
		return value;
	}

	private i8(): number {
		this.need(1);
		const value = this.view.getInt8(this.offset);
		this.offset += 1;
		return value;
	}

	private i16(): number {
		this.need(2);
		const value = this.view.getInt16(this.offset, this.little);
		this.offset += 2;
		return value;
	}

	private u16(): number {
		this.need(2);
		const value = this.view.getUint16(this.offset, this.little);
		this.offset += 2;
		return value;
	}

	private i32(): number {
		this.need(4);
		const value = this.view.getInt32(this.offset, this.little);
		this.offset += 4;
		return value;
	}

	private i64(): bigint {
		this.need(8);
		const value = this.view.getBigInt64(this.offset, this.little);
		this.offset += 8;
		return value;
	}

	string(): string {
		const length = this.u16();
		this.need(length);
		const value = this.decoder.decode(
			this.bytes.subarray(this.offset, this.offset + length)
		);
		this.offset += length;
		return value;
	}

	private length(): number {
		const length = this.i32();
		if (length < 0) {
			throw new RangeError("negative NBT length");
		}
		this.count(length);
		return length;
	}

	private numberArray(width: 4 | 8): NbtValue[] {
		const length = this.length();
		this.need(length * width);
		const out: NbtValue[] = [];
		for (let i = 0; i < length; i += 1) {
			out.push(width === 4 ? this.i32() : this.i64());
		}
		return out;
	}

	private list(depth: number): NbtValue[] {
		const type = this.u8();
		const length = this.length();
		if (type === TAG_END && length > 0) {
			throw new RangeError("list of TAG_End");
		}
		const out: NbtValue[] = [];
		for (let i = 0; i < length; i += 1) {
			out.push(this.payload(type, depth + 1));
		}
		return out;
	}

	compound(depth: number): { [key: string]: NbtValue } {
		const out: { [key: string]: NbtValue } = {};
		for (;;) {
			const type = this.u8();
			if (type === TAG_END) {
				return out;
			}
			this.count(1);
			const name = this.string();
			out[name] = this.payload(type, depth + 1);
		}
	}

	payload(type: number, depth: number): NbtValue {
		if (depth > MAX_DEPTH) {
			throw new RangeError("NBT nested too deeply");
		}
		switch (type) {
			case TAG_BYTE:
				return this.i8();
			case TAG_SHORT:
				return this.i16();
			case TAG_INT:
				return this.i32();
			case TAG_LONG:
				return this.i64();
			case TAG_FLOAT: {
				this.need(4);
				const value = this.view.getFloat32(this.offset, this.little);
				this.offset += 4;
				return value;
			}
			case TAG_DOUBLE: {
				this.need(8);
				const value = this.view.getFloat64(this.offset, this.little);
				this.offset += 8;
				return value;
			}
			case TAG_BYTE_ARRAY: {
				const length = this.length();
				this.need(length);
				const value = this.bytes.slice(this.offset, this.offset + length);
				this.offset += length;
				return value;
			}
			case TAG_STRING:
				return this.string();
			case TAG_LIST:
				return this.list(depth);
			case TAG_COMPOUND:
				return this.compound(depth);
			case TAG_INT_ARRAY:
				return this.numberArray(4);
			case TAG_LONG_ARRAY:
				return this.numberArray(8);
			default:
				throw new RangeError(`unknown NBT tag ${type}`);
		}
	}
}

/** Parse a named root compound. Throws on malformed input. */
export function parseNbt(
	bytes: Uint8Array,
	littleEndian = false
): { [key: string]: NbtValue } {
	const reader = new NbtReader(bytes, littleEndian);
	const type = reader.u8();
	if (type !== TAG_COMPOUND) {
		throw new RangeError("NBT root is not a compound");
	}
	reader.string();
	return reader.compound(0);
}

function isCompound(
	value: NbtValue | undefined
): value is { [key: string]: NbtValue } {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Uint8Array)
	);
}

function seedString(value: NbtValue | undefined): string | null {
	if (typeof value === "bigint" || typeof value === "number") {
		return String(value);
	}
	return null;
}

/**
 * The world seed from a `level.dat`, as a decimal string; null when the
 * file is malformed or has no seed (newer formats may move it).
 * Java: `Data.WorldGenSettings.seed` (1.16+) or `Data.RandomSeed`.
 * Bedrock: `RandomSeed`.
 */
export function levelDatSeed(bytes: Uint8Array): string | null {
	try {
		if (bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1) {
			const inflated = gunzipSync(bytes, {
				maxOutputLength: NBT_MAX_INFLATED_BYTES,
			});
			const root = parseNbt(inflated, false);
			const data = root.Data;
			if (!isCompound(data)) {
				return null;
			}
			const settings = data.WorldGenSettings;
			return (
				(isCompound(settings) ? seedString(settings.seed) : null) ??
				seedString(data.RandomSeed)
			);
		}
		if (bytes.byteLength <= BEDROCK_HEADER_BYTES) {
			return null;
		}
		const root = parseNbt(bytes.subarray(BEDROCK_HEADER_BYTES), true);
		return seedString(root.RandomSeed);
	} catch {
		return null;
	}
}
