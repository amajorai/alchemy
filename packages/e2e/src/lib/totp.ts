import { createHmac } from "node:crypto";

import {
	TOTP_DIGITS,
	TOTP_PERIOD_SECONDS,
} from "@alchemy/shared/account-security";

/**
 * RFC 6238 TOTP (HMAC-SHA1, the authenticator-app default) for the 2FA
 * specs: the test "scans" the `totpURI` Better Auth returns and computes the
 * codes itself, so no authenticator dependency is needed.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BITS_PER_CHAR = 5;
const BITS_PER_BYTE = 8;
const BINARY = 2;
/** RFC 4226 dynamic truncation: the low nibble of the last byte. */
const OFFSET_MODULUS = 16;
/** ... and the top bit of the 31-bit result is masked. */
const TRUNCATE_MODULUS = 2 ** 31;
const COUNTER_BYTES = 8;
const PADDING_OR_SPACE = /[=\s]/g;

/** RFC 4648 base32 (case-insensitive, padding and spaces ignored). */
export function base32Decode(input: string): Buffer {
	const clean = input.replaceAll(PADDING_OR_SPACE, "").toUpperCase();
	let bits = "";
	for (const char of clean) {
		const value = BASE32_ALPHABET.indexOf(char);
		if (value === -1) {
			throw new Error(`invalid base32 character "${char}"`);
		}
		bits += value.toString(BINARY).padStart(BITS_PER_CHAR, "0");
	}
	const bytes: number[] = [];
	for (
		let start = 0;
		start + BITS_PER_BYTE <= bits.length;
		start += BITS_PER_BYTE
	) {
		bytes.push(
			Number.parseInt(bits.slice(start, start + BITS_PER_BYTE), BINARY)
		);
	}
	return Buffer.from(bytes);
}

export interface TotpParams {
	digits: number;
	period: number;
	secret: Buffer;
}

/** The secret and parameters of an `otpauth://totp/...` URI. */
export function parseTotpUri(uri: string): TotpParams {
	const url = new URL(uri);
	if (url.protocol !== "otpauth:" || url.host !== "totp") {
		throw new Error(`not an otpauth TOTP URI: ${url.protocol}//${url.host}`);
	}
	const secret = url.searchParams.get("secret");
	if (!secret) {
		throw new Error("the TOTP URI has no secret");
	}
	const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toUpperCase();
	if (algorithm !== "SHA1") {
		throw new Error(`unsupported TOTP algorithm ${algorithm}`);
	}
	return {
		digits: Number(url.searchParams.get("digits") ?? TOTP_DIGITS),
		period: Number(url.searchParams.get("period") ?? TOTP_PERIOD_SECONDS),
		secret: base32Decode(secret),
	};
}

/** RFC 4226 HOTP value for `counter`. */
export function hotp(secret: Buffer, counter: number, digits: number): string {
	const message = Buffer.alloc(COUNTER_BYTES);
	message.writeBigUInt64BE(BigInt(counter));
	const digest = createHmac("sha1", secret).update(message).digest();
	const offset = (digest.at(-1) ?? 0) % OFFSET_MODULUS;
	const binary = digest.readUInt32BE(offset) % TRUNCATE_MODULUS;
	return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The TOTP code at `atMs` (default: now). */
export function totp(params: TotpParams, atMs: number = Date.now()): string {
	return hotp(
		params.secret,
		Math.floor(atMs / 1000 / params.period),
		params.digits
	);
}

/** Milliseconds until the current TOTP step ends. */
export function msUntilNextStep(
	params: TotpParams,
	atMs: number = Date.now()
): number {
	const periodMs = params.period * 1000;
	return periodMs - (atMs % periodMs);
}
