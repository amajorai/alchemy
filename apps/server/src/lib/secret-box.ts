import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
} from "node:crypto";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;

/**
 * Authenticated encryption of small secrets at rest (v3 F1: notification
 * targets and webhook signing secrets). The key is derived with HKDF from
 * the platform secret (BETTER_AUTH_SECRET) and a purpose label, so rotating
 * the platform secret invalidates stored values (channels then need their
 * target re-entered). Format: `v1.<iv>.<tag>.<ciphertext>` (base64url).
 */
export class SecretBox {
	private readonly key: Buffer;

	constructor(secret: string, purpose: string) {
		if (secret.length < 16) {
			throw new Error("SecretBox needs a secret of at least 16 characters");
		}
		this.key = Buffer.from(
			hkdfSync(
				"sha256",
				secret,
				"alchemy-game-cloud",
				`secret-box:${purpose}`,
				KEY_BYTES
			)
		);
	}

	seal(plaintext: string): string {
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv(ALGORITHM, this.key, iv);
		const ciphertext = Buffer.concat([
			cipher.update(plaintext, "utf8"),
			cipher.final(),
		]);
		const tag = cipher.getAuthTag();
		return [
			VERSION,
			iv.toString("base64url"),
			tag.toString("base64url"),
			ciphertext.toString("base64url"),
		].join(".");
	}

	/** The plaintext, or null when the value is malformed or was sealed with another key. */
	open(sealed: string): string | null {
		const [version, iv, tag, ciphertext] = sealed.split(".");
		if (!(version === VERSION && iv && tag && ciphertext !== undefined)) {
			return null;
		}
		try {
			const decipher = createDecipheriv(
				ALGORITHM,
				this.key,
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
}
