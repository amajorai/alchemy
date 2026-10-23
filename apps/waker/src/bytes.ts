/**
 * Small binary helpers shared by the wire protocols. Everything works on
 * plain `Uint8Array`s so the protocol modules stay pure and testable
 * without sockets.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function utf8(text: string): Uint8Array {
	return encoder.encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
	return decoder.decode(bytes);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (const part of parts) {
		total += part.length;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** Truncate a UTF-8 string to at most `maxBytes` without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
	if (encoder.encode(text).length <= maxBytes) {
		return text;
	}
	let out = "";
	let size = 0;
	for (const char of text) {
		const charSize = encoder.encode(char).length;
		if (size + charSize > maxBytes) {
			break;
		}
		out += char;
		size += charSize;
	}
	return out;
}

/** Growable writer for little/big-endian fields. */
export class ByteWriter {
	private buffer = new Uint8Array(64);
	private view = new DataView(this.buffer.buffer);
	private length = 0;

	private ensure(extra: number): void {
		if (this.length + extra <= this.buffer.length) {
			return;
		}
		let size = this.buffer.length * 2;
		while (size < this.length + extra) {
			size *= 2;
		}
		const next = new Uint8Array(size);
		next.set(this.buffer.subarray(0, this.length));
		this.buffer = next;
		this.view = new DataView(next.buffer);
	}

	bytes(data: Uint8Array): this {
		this.ensure(data.length);
		this.buffer.set(data, this.length);
		this.length += data.length;
		return this;
	}

	u8(value: number): this {
		this.ensure(1);
		this.view.setUint8(this.length, value & 0xff);
		this.length += 1;
		return this;
	}

	u16be(value: number): this {
		this.ensure(2);
		this.view.setUint16(this.length, value, false);
		this.length += 2;
		return this;
	}

	u16le(value: number): this {
		this.ensure(2);
		this.view.setUint16(this.length, value, true);
		this.length += 2;
		return this;
	}

	i32le(value: number): this {
		this.ensure(4);
		this.view.setInt32(this.length, value, true);
		this.length += 4;
		return this;
	}

	u64be(value: bigint): this {
		this.ensure(8);
		this.view.setBigUint64(this.length, BigInt.asUintN(64, value), false);
		this.length += 8;
		return this;
	}

	/** NUL-terminated UTF-8 string (Source engine `string`). */
	cString(text: string): this {
		return this.bytes(utf8(text.replaceAll("\0", ""))).u8(0);
	}

	finish(): Uint8Array {
		return this.buffer.slice(0, this.length);
	}
}

/** Bounds-checked reader; every accessor returns null past the end. */
export class ByteReader {
	private readonly data: Uint8Array;
	private readonly view: DataView;
	offset: number;

	constructor(data: Uint8Array, offset = 0) {
		this.data = data;
		this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
		this.offset = offset;
	}

	get remaining(): number {
		return this.data.length - this.offset;
	}

	u8(): number | null {
		if (this.remaining < 1) {
			return null;
		}
		const value = this.view.getUint8(this.offset);
		this.offset += 1;
		return value;
	}

	u16be(): number | null {
		if (this.remaining < 2) {
			return null;
		}
		const value = this.view.getUint16(this.offset, false);
		this.offset += 2;
		return value;
	}

	u16le(): number | null {
		if (this.remaining < 2) {
			return null;
		}
		const value = this.view.getUint16(this.offset, true);
		this.offset += 2;
		return value;
	}

	i32le(): number | null {
		if (this.remaining < 4) {
			return null;
		}
		const value = this.view.getInt32(this.offset, true);
		this.offset += 4;
		return value;
	}

	u64be(): bigint | null {
		if (this.remaining < 8) {
			return null;
		}
		const value = this.view.getBigUint64(this.offset, false);
		this.offset += 8;
		return value;
	}

	take(length: number): Uint8Array | null {
		if (length < 0 || this.remaining < length) {
			return null;
		}
		const out = this.data.subarray(this.offset, this.offset + length);
		this.offset += length;
		return out;
	}

	/** NUL-terminated string; null when no terminator is present. */
	cString(): string | null {
		const end = this.data.indexOf(0, this.offset);
		if (end < 0) {
			return null;
		}
		const text = fromUtf8(this.data.subarray(this.offset, end));
		this.offset = end + 1;
		return text;
	}
}

/** Cryptographically random signed int32 (never 0 or -1, which Source treats specially). */
export function randomInt32(): number {
	const value = new Int32Array(1);
	for (;;) {
		crypto.getRandomValues(value);
		const candidate = value[0] ?? 0;
		if (candidate !== 0 && candidate !== -1) {
			return candidate;
		}
	}
}

/** Cryptographically random unsigned int64. */
export function randomUint64(): bigint {
	const value = new BigUint64Array(1);
	crypto.getRandomValues(value);
	return value[0] ?? 1n;
}
