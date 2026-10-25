import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
} from "node:crypto";

const V1 = "v1";
const V2 = "v2";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const MIN_SECRET_CHARS = 16;
const VERSION_PATTERN = /^\d{1,9}$/;

/** v7 L3a: one platform secret of the keyring (`BETTER_AUTH_SECRETS`). */
export interface PlatformSecret {
	value: string;
	version: number;
}

interface DerivedKey {
	key: Buffer;
	version: number;
}

function deriveKey(secret: string, purpose: string): Buffer {
	if (secret.length < MIN_SECRET_CHARS) {
		throw new Error("SecretBox needs a secret of at least 16 characters");
	}
	return Buffer.from(
		hkdfSync(
			"sha256",
			secret,
			"alchemy-game-cloud",
			`secret-box:${purpose}`,
			KEY_BYTES
		)
	);
}

function decrypt(
	key: Buffer,
	iv: string,
	tag: string,
	ciphertext: string
): string | null {
	try {
		const decipher = createDecipheriv(
			ALGORITHM,
			key,
			Buffer.from(iv, "base64url")
		);
		const authTag = Buffer.from(tag, "base64url");
		if (authTag.length !== TAG_BYTES) {
			return null;
		}
		decipher.setAuthTag(authTag);
		return Buffer.concat([
			decipher.update(Buffer.from(ciphertext, "base64url")),
			decipher.final(),
		]).toString("utf8");
	} catch {
		return null;
	}
}

/** The key version a sealed value names (`v2` only; null for v1 / malformed). */
export function sealedKeyVersion(sealed: string): number | null {
	const [format, version] = sealed.split(".");
	return format === V2 && version && VERSION_PATTERN.test(version)
		? Number(version)
		: null;
}

/**
 * Authenticated encryption of small secrets at rest (v3 F1: notification
 * targets and webhook signing secrets). Keys are derived with HKDF from
 * the platform secret(s) and a purpose label.
 *
 * v7 L3a: a keyring. `seal` uses the first (current) secret and writes
 * `v2.<keyVersion>.<iv>.<tag>.<ciphertext>` (base64url); `open` tries the
 * named version, and pre-v7 `v1.<iv>.<tag>.<ciphertext>` payloads every
 * key. {@link needsReseal} tells which stored values a rotation left on an
 * older key, so they can be re-sealed lazily (the notifier after a
 * delivery) or in bulk (`src/cli/rotate-platform-secret.ts --reseal`).
 */
export class SecretBox {
	private readonly keys: DerivedKey[];

	/** A single secret (version 0) or the keyring, current first. */
	constructor(secrets: string | readonly PlatformSecret[], purpose: string) {
		const ring =
			typeof secrets === "string" ? [{ value: secrets, version: 0 }] : secrets;
		if (ring.length === 0) {
			throw new Error("SecretBox needs at least one secret");
		}
		this.keys = ring.map((secret) => ({
			key: deriveKey(secret.value, purpose),
			version: secret.version,
		}));
	}

	/** Version of the key new values are sealed with. */
	get currentVersion(): number {
		return (this.keys[0] as DerivedKey).version;
	}

	seal(plaintext: string): string {
		const current = this.keys[0] as DerivedKey;
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv(ALGORITHM, current.key, iv);
		const ciphertext = Buffer.concat([
			cipher.update(plaintext, "utf8"),
			cipher.final(),
		]);
		const tag = cipher.getAuthTag();
		return [
			V2,
			String(current.version),
			iv.toString("base64url"),
			tag.toString("base64url"),
			ciphertext.toString("base64url"),
		].join(".");
	}

	/** The plaintext, or null when the value is malformed or no configured key opens it. */
	open(sealed: string): string | null {
		const parts = sealed.split(".");
		if (parts[0] === V2) {
			const [, version, iv, tag, ciphertext] = parts;
			if (
				!(
					parts.length === 5 &&
					version &&
					VERSION_PATTERN.test(version) &&
					iv &&
					tag &&
					ciphertext !== undefined
				)
			) {
				return null;
			}
			const key = this.keys.find((entry) => entry.version === Number(version));
			return key ? decrypt(key.key, iv, tag, ciphertext) : null;
		}
		if (parts[0] === V1 && parts.length === 4) {
			const [, iv, tag, ciphertext] = parts;
			if (!(iv && tag && ciphertext !== undefined)) {
				return null;
			}
			for (const { key } of this.keys) {
				const plaintext = decrypt(key, iv, tag, ciphertext);
				if (plaintext !== null) {
					return plaintext;
				}
			}
		}
		return null;
	}

	/**
	 * Whether a stored value should be re-sealed with the current key: v1
	 * payloads and v2 payloads of an older version. Values no key opens
	 * are not re-sealable (false).
	 */
	needsReseal(sealed: string): boolean {
		if (sealedKeyVersion(sealed) === this.currentVersion) {
			return false;
		}
		return this.open(sealed) !== null;
	}

	/** The value re-sealed with the current key, or null when it is current or unreadable. */
	reseal(sealed: string): string | null {
		if (!this.needsReseal(sealed)) {
			return null;
		}
		const plaintext = this.open(sealed);
		return plaintext === null ? null : this.seal(plaintext);
	}
}
