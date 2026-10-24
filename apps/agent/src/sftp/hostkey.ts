import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SFTP_HOST_KEY_FILE } from "@alchemy/shared/sftp";
import { randomId } from "../util";

/** The ssh2 module, loaded lazily (only agents with SFTP enabled need it). */
export type Ssh2Module = typeof import("ssh2");

export interface HostKey {
	/** `SHA256:<unpadded base64>` of the public key blob (OpenSSH style). */
	fingerprint: string;
	/** OpenSSH-format private key. */
	privateKey: string;
}

const PADDING = /[=]+$/;

/** OpenSSH fingerprint of a private key, or null when it does not parse. */
export function fingerprintOf(
	ssh2: Ssh2Module,
	privateKey: string
): string | null {
	const parsed = ssh2.utils.parseKey(privateKey);
	if (parsed instanceof Error || Array.isArray(parsed)) {
		return null;
	}
	const digest = createHash("sha256")
		.update(parsed.getPublicSSH())
		.digest("base64");
	return `SHA256:${digest.replace(PADDING, "")}`;
}

/** Read the persisted host key from `dir`; null when missing or unreadable. */
export async function loadHostKey(
	ssh2: Ssh2Module,
	dir: string
): Promise<HostKey | null> {
	let privateKey: string;
	try {
		privateKey = await readFile(join(dir, SFTP_HOST_KEY_FILE), "utf8");
	} catch {
		return null;
	}
	const fingerprint = fingerprintOf(ssh2, privateKey);
	return fingerprint ? { fingerprint, privateKey } : null;
}

/** Attempts at generating a usable key (see {@link generateHostKey}). */
const GENERATE_ATTEMPTS = 10;
const SELF_TEST = Buffer.from("alchemy sftp host key self-test");

/**
 * A fresh ed25519 key that ssh2 can parse and sign with. ssh2's pure-JS
 * key generation (the path it takes under Bun) occasionally emits a key its
 * own parser rejects (seen ~1 in 300), so each key is checked and
 * regenerated when unusable.
 */
export function generateHostKey(ssh2: Ssh2Module): HostKey {
	for (let attempt = 0; attempt < GENERATE_ATTEMPTS; attempt += 1) {
		const { private: privateKey } = ssh2.utils.generateKeyPairSync("ed25519");
		const parsed = ssh2.utils.parseKey(privateKey);
		if (parsed instanceof Error || Array.isArray(parsed)) {
			continue;
		}
		const signature = parsed.sign(SELF_TEST);
		const fingerprint = fingerprintOf(ssh2, privateKey);
		if (
			fingerprint &&
			!(signature instanceof Error) &&
			parsed.verify(SELF_TEST, signature) === true
		) {
			return { fingerprint, privateKey };
		}
	}
	throw new Error("could not generate a usable SFTP host key");
}

/**
 * The persisted ed25519 host key, generated (OpenSSH format, via ssh2's own
 * generator: its parser cannot read Node's PKCS#8 ed25519 keys) and written
 * atomically with mode 0600 on first use. An unreadable key file is replaced.
 */
export async function ensureHostKey(
	ssh2: Ssh2Module,
	dir: string
): Promise<HostKey> {
	const existing = await loadHostKey(ssh2, dir);
	if (existing) {
		return existing;
	}
	await mkdir(dir, { mode: 0o700, recursive: true });
	const { fingerprint, privateKey } = generateHostKey(ssh2);
	const path = join(dir, SFTP_HOST_KEY_FILE);
	const temp = `${path}.${randomId(6)}.tmp`;
	try {
		await writeFile(temp, privateKey, { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
	return { fingerprint, privateKey };
}
