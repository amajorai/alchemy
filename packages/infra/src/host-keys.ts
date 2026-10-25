/**
 * v7 L5a: deterministic per-VM SSH host keys.
 *
 * Every SSH session Alchemy opens to a VM (agent, waker, supervisor and
 * site deploys) used to run with `StrictHostKeyChecking=no`, so an on-path
 * attacker could impersonate a fresh VM and receive the deploy bundle and
 * its tokens. With `INFRA_HOST_KEYS=1` (wakers, platform, docs) or
 * `GS_HOST_KEYS=1` (game stacks, set by the provisioner) each stack keeps a
 * 32-byte seed in its Alchemy state (`Random("HostKeySeed")`, Redacted),
 * derives one ed25519 host key per VM from it, injects the key through a
 * `#cloud-config` wrapper ({@link withHostKey}) and pins the public half in
 * the patched `Hetzner.Service` SSH (`hostPublicKey`,
 * patches/alchemy@2.0.0-beta.83.patch).
 *
 * The seed is stable across deploys, so the user data (and therefore the
 * VM) stays deterministic; a replaced or re-woken VM gets the same key.
 * Disabled, the user data keeps today's bytes. The seed itself is declared
 * either way, so turning the switch on for a running VM resolves the
 * wrapped user data at plan time and replaces the VM (it never updates in
 * place, keeping cloud-init's random keys while the deploy pins ours).
 */
import {
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
} from "node:crypto";

import {
	HOST_KEY_FINGERPRINT_OUTPUT,
	HOST_KEY_PUBLIC_OUTPUT,
	HostKeyFingerprintSchema,
	INFRA_HOST_KEYS_ENV,
} from "@alchemy/shared/fleet";
import { map as mapOutput, type Output } from "alchemy/Output";
import { Random } from "alchemy/Random";
import { Effect, Redacted } from "effect";

/** Logical id of the per-stack seed resource. */
export const HOST_KEY_SEED_ID = "HostKeySeed";
/** Seed length (an ed25519 private key is a 32-byte seed). */
export const HOST_KEY_SEED_BYTES = 32;
/** Where the wrapped first-boot script is written and run from. */
export const HOST_KEY_BOOT_SCRIPT_PATH = "/var/lib/alchemy/boot.sh";
/** Per-stack switch the provisioner sets on game stacks. */
export const GAME_HOST_KEYS_ENV = "GS_HOST_KEYS";

const SEED_HEX = /^[0-9a-f]{64}$/;
const COMMENT = /^[A-Za-z0-9._@:-]{1,64}$/;
const PADDING = /[=]+$/;
const BASE64_LINE = /.{1,70}/g;
/** Printable ASCII plus tab, or any non-ASCII character (UTF-8 in YAML). */
const YAML_UNSAFE = /[^\t\x20-\x7e\u0080-￿\n]/;
const SHEBANG = "#!";
/** DER prefix of a PKCS#8 ed25519 private key; the 32-byte seed follows. */
const PKCS8_ED25519_PREFIX = Buffer.from(
	"302e020100300506032b657004220420",
	"hex"
);
const ED25519_RAW_BYTES = 32;
/** OpenSSH's per-key "checkint"; fixed so the encoding is deterministic. */
const OPENSSH_CHECKINT = 0xa1_b2_c3_d4;
const OPENSSH_BLOCK_SIZE = 8;

export interface HostKey {
	/** `SHA256:<unpadded base64>` of the public key blob (`ssh-keygen -lf`). */
	readonly fingerprint: string;
	/** `-----BEGIN OPENSSH PRIVATE KEY-----` (openssh-key-v1, unencrypted). */
	readonly privateOpenSsh: string;
	/** `ssh-ed25519 <base64> <comment>`. */
	readonly publicLine: string;
}

/** Whether host keys are on for this stack (`<name>=1`). */
export const hostKeysEnabled = (
	env: NodeJS.ProcessEnv,
	name: string = INFRA_HOST_KEYS_ENV
): boolean => env[name]?.trim() === "1";

const u32be = (value: number): Buffer => {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32BE(value);
	return buffer;
};

const sshString = (data: Buffer | string): Buffer => {
	const buffer = typeof data === "string" ? Buffer.from(data) : data;
	return Buffer.concat([u32be(buffer.length), buffer]);
};

/**
 * Encode an ed25519 key pair as an OpenSSH public line and an unencrypted
 * `openssh-key-v1` private key. Adapted from alchemy@2.0.0-beta.83
 * `src/Hetzner/Server.ts` `encodeOpenSshEd25519` (Apache-2.0, Copyright
 * Sam Goodwin), which encodes the Servers' deploy keys the same way.
 */
const encodeOpenSshEd25519 = (
	publicRaw: Buffer,
	seed: Buffer,
	comment: string
): { privateKey: string; publicBlob: Buffer; publicLine: string } => {
	const algorithm = Buffer.from("ssh-ed25519");
	const publicBlob = Buffer.concat([
		sshString(algorithm),
		sshString(publicRaw),
	]);
	const publicLine = `ssh-ed25519 ${publicBlob.toString("base64")} ${comment}`;

	const check = u32be(OPENSSH_CHECKINT);
	const inner = Buffer.concat([
		check,
		check,
		sshString(algorithm),
		sshString(publicRaw),
		sshString(Buffer.concat([seed, publicRaw])),
		sshString(comment),
	]);
	const padLength =
		(OPENSSH_BLOCK_SIZE - (inner.length % OPENSSH_BLOCK_SIZE)) %
		OPENSSH_BLOCK_SIZE;
	const padding = Buffer.from(
		Array.from({ length: padLength }, (_, index) => index + 1)
	);
	const body = Buffer.concat([
		Buffer.from("openssh-key-v1\0"),
		sshString("none"),
		sshString("none"),
		sshString(""),
		u32be(1),
		sshString(publicBlob),
		sshString(Buffer.concat([inner, padding])),
	]);
	const base64 = body.toString("base64");
	const wrapped = base64.match(BASE64_LINE)?.join("\n") ?? base64;
	return {
		privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`,
		publicBlob,
		publicLine,
	};
};

/** OpenSSH fingerprint (`SHA256:` + unpadded base64) of a public key blob. */
export const fingerprintOfBlob = (publicBlob: Buffer): string =>
	`SHA256:${createHash("sha256").update(publicBlob).digest("base64").replace(PADDING, "")}`;

/**
 * The ed25519 host key of a 32-byte seed (64 hex characters). Pure and
 * deterministic: the same seed and comment always give the same bytes.
 */
export const hostKeyFromSeed = (seedHex: string, comment: string): HostKey => {
	if (!SEED_HEX.test(seedHex)) {
		throw new Error("host key seed must be 32 bytes of lowercase hex");
	}
	if (!COMMENT.test(comment)) {
		throw new Error(`invalid host key comment "${comment}"`);
	}
	const seed = Buffer.from(seedHex, "hex");
	const privateKey = createPrivateKey({
		format: "der",
		key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
		type: "pkcs8",
	});
	const spki = createPublicKey(privateKey).export({
		format: "der",
		type: "spki",
	});
	const publicRaw = spki.subarray(spki.length - ED25519_RAW_BYTES);
	const encoded = encodeOpenSshEd25519(publicRaw, seed, comment);
	const fingerprint = HostKeyFingerprintSchema.parse(
		fingerprintOfBlob(encoded.publicBlob)
	);
	return {
		fingerprint,
		privateOpenSsh: encoded.privateKey,
		publicLine: encoded.publicLine,
	};
};

/**
 * The seed of one VM's key: HMAC-SHA256(stack seed, VM logical id), so
 * every VM of a stack (control plane, each waker) gets its own key from
 * the one persisted seed.
 */
export const deriveHostKeySeed = (
	stackSeedHex: string,
	vmId: string
): string => {
	if (!SEED_HEX.test(stackSeedHex)) {
		throw new Error("host key seed must be 32 bytes of lowercase hex");
	}
	return createHmac("sha256", Buffer.from(stackSeedHex, "hex"))
		.update(`alchemy-host-key:${vmId}`)
		.digest("hex");
};

const indent = (text: string, prefix: string): string =>
	text
		.split("\n")
		.map((line) => (line.length > 0 ? `${prefix}${line}` : line))
		.join("\n");

/**
 * Wrap a first-boot `#!` script in a `#cloud-config` that installs `key` as
 * the VM's only SSH host key (`ssh_deletekeys`, no generated keys) and runs
 * the script from {@link HOST_KEY_BOOT_SCRIPT_PATH} via `runcmd`. Alchemy
 * puts its own bootstrap in `part-001`; cloud-init's scripts-user runs
 * `part-001` before `runcmd`, so the order of today's two parts is kept.
 */
export const withHostKey = (script: string, key: HostKey): string => {
	if (!script.startsWith(SHEBANG)) {
		throw new Error("withHostKey expects a #! script");
	}
	if (YAML_UNSAFE.test(script)) {
		throw new Error(
			"the first-boot script contains a control character YAML cannot carry"
		);
	}
	const body = script.endsWith("\n") ? script : `${script}\n`;
	return [
		"#cloud-config",
		"# alchemy-game-cloud: pinned SSH host key (v7 L5) and the first-boot script",
		"ssh_deletekeys: true",
		"ssh_genkeytypes: []",
		"ssh_keys:",
		"  ed25519_private: |",
		indent(key.privateOpenSsh.trimEnd(), "    "),
		`  ed25519_public: ${JSON.stringify(key.publicLine)}`,
		"write_files:",
		`  - path: ${HOST_KEY_BOOT_SCRIPT_PATH}`,
		"    owner: root:root",
		'    permissions: "0700"',
		"    content: |",
		indent(body.trimEnd(), "      "),
		"runcmd:",
		`  - [/bin/bash, ${HOST_KEY_BOOT_SCRIPT_PATH}]`,
		"",
	].join("\n");
};

/** The first-boot document: the script itself, or wrapped with the host key. */
export const firstBootUserData = (
	script: string,
	key: HostKey | undefined
): string => (key ? withHostKey(script, key) : script);

const seedHexOf = (value: unknown): string => {
	const raw = Redacted.isRedacted(value) ? Redacted.value(value) : value;
	if (typeof raw !== "string") {
		throw new Error("HostKeySeed has no value");
	}
	return raw;
};

/**
 * Declare the stack's persisted seed (`Random("HostKeySeed")`, 32 bytes,
 * Redacted in state). Declare it once per stack and derive each VM's key
 * with {@link hostKeyFor}. The stack must provide `RandomProvider()`.
 */
export const declareHostKeySeed = Effect.gen(function* () {
	const seed = yield* Random(HOST_KEY_SEED_ID, { bytes: HOST_KEY_SEED_BYTES });
	return seed.text as unknown as Output<Redacted.Redacted<string>>;
});

/** One VM's host key, derived from the stack seed and the VM's logical id. */
export const hostKeyFor = (
	seed: Output<Redacted.Redacted<string>>,
	vmId: string,
	comment: string
): Output<HostKey> =>
	mapOutput(seed, (value) =>
		hostKeyFromSeed(deriveHostKeySeed(seedHexOf(value), vmId), comment)
	) as unknown as Output<HostKey>;

/** The pinned public line of an (optional) host key output, for `hostPublicKey`. */
export const hostPublicKeyOf = (
	key: Output<HostKey> | undefined
): { hostPublicKey: string } | Record<string, never> =>
	key
		? {
				hostPublicKey: mapOutput(
					key,
					(value) => value.publicLine
				) as unknown as string,
			}
		: {};

/** The `hostKeyFingerprint` / `hostKeyPublic` stack outputs (null when disabled). */
export const hostKeyOutputs = (
	key: Output<HostKey> | undefined
): {
	[HOST_KEY_FINGERPRINT_OUTPUT]: Output<string> | null;
	[HOST_KEY_PUBLIC_OUTPUT]: Output<string> | null;
} => ({
	[HOST_KEY_FINGERPRINT_OUTPUT]: key
		? (mapOutput(
				key,
				(value) => value.fingerprint
			) as unknown as Output<string>)
		: null,
	[HOST_KEY_PUBLIC_OUTPUT]: key
		? (mapOutput(key, (value) => value.publicLine) as unknown as Output<string>)
		: null,
});
