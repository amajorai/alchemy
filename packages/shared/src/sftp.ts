import { z } from "zod";

/**
 * SFTP (v4 F9). Agents with feature "sftp" run an SFTP-only SSH server
 * (the `ssh2` package, pure-JS crypto under Bun) on {@link SFTP_PORT} while
 * `GameRuntimeConfig.sftp.enabled`. There is no shell, exec, port
 * forwarding or agent forwarding: only the `sftp` subsystem.
 *
 * Login: username `<sftpId>.<slug>` (see {@link formatSftpUsername}),
 * password = the user's SFTP password generated in the panel (returned
 * once, stored as an argon2id hash on the control plane). The agent never
 * sees hashes: on every password attempt it sends the `sftp.auth` agent
 * request through the tunnel; the control plane checks that the slug is
 * the tunnel's own server, verifies the password and the user's live
 * access (owner, or member with `files.read`; `files.write` for writes)
 * and answers with {@link SftpAuthResultSchema}.
 *
 * Every operation is resolved through the agent's safe-path rules
 * (relative to the data root, no `..` escape, no symlink leaving the root)
 * and executed by a per-session helper process that has dropped to the
 * game's uid/gid (the same containment as the file manager's owned
 * helper). Write operations are refused with SSH_FX_PERMISSION_DENIED
 * unless the session has `write`.
 *
 * The host key (ed25519, OpenSSH format) is generated once and persisted
 * in the agent state dir on the Volume (`<stateDir>/sftp_host_ed25519`,
 * 0600), so it survives hibernation and VM replacement; its fingerprint is
 * reported in `sftp.status` / `health` events and shown in the panel.
 *
 *   GET    /api/account/sftp                 -> SftpCredentialDto              (signed in)
 *   POST   /api/account/sftp                 -> SftpCredentialCreatedDto       (create or rotate; password returned once)
 *   DELETE /api/account/sftp                 -> { ok }                         (revoke; agents close sessions)
 *   GET    /api/servers/:id/sftp             -> SftpServerInfoDto              [files.read]
 *   PATCH  /api/servers/:id { sftpEnabled }  -> GameServerDto                  [settings] (opens/closes the firewall port: network redeploy)
 */

export const SFTP_PORT = 2022;
/** Random bytes behind an SFTP password (base64url: 32 chars). */
export const SFTP_PASSWORD_BYTES = 24;
/** Length of the random per-user SFTP id (the username's first part). */
export const SFTP_ID_LENGTH = 8;
/** Alphabet of the SFTP id: lowercase base32 without ambiguous characters. */
export const SFTP_ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
/** Sessions are closed after this long and must log in again. */
export const SFTP_SESSION_MAX_SECONDS = 12 * 60 * 60;
/** Concurrent SFTP sessions per server (agent-side limit). */
export const SFTP_MAX_SESSIONS = 8;
/** Failed logins per (username, remote IP) per minute before the agent refuses without asking. */
export const SFTP_AUTH_FAILURES_PER_MINUTE = 5;
/** Control-plane limit for `sftp.auth` requests per server per minute. */
export const SFTP_AUTH_REQUESTS_PER_MINUTE = 60;
/** File name of the persisted host key inside the agent state dir. */
export const SFTP_HOST_KEY_FILE = "sftp_host_ed25519";

const SFTP_ID = new RegExp(`^[${SFTP_ID_ALPHABET}]{${SFTP_ID_LENGTH}}$`);
const SLUG = /^[a-z0-9-]{3,40}$/;
/** OpenSSH-style fingerprint: `SHA256:<unpadded base64>`. */
export const SFTP_FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

export function isValidSftpId(id: string): boolean {
	return SFTP_ID.test(id);
}

/** `<sftpId>.<slug>`, e.g. `k7m2x9qa.mc-ab12cd`. */
export function formatSftpUsername(sftpId: string, slug: string): string {
	return `${sftpId}.${slug}`;
}

/** Split a username into its parts, or null when malformed. */
export function parseSftpUsername(
	username: string
): { sftpId: string; slug: string } | null {
	const dot = username.indexOf(".");
	if (dot < 0) {
		return null;
	}
	const sftpId = username.slice(0, dot);
	const slug = username.slice(dot + 1);
	return isValidSftpId(sftpId) && SLUG.test(slug) ? { sftpId, slug } : null;
}

/** Runtime config of the SFTP server (`GameRuntimeConfig.sftp`, feature "sftp"). */
export const SftpRuntimeSchema = z.object({
	enabled: z.boolean(),
	port: z.number().int().min(1024).max(65_535).default(SFTP_PORT),
});
export type SftpRuntime = z.infer<typeof SftpRuntimeSchema>;

/** Agent request `sftp.auth` params (agent -> control). */
export const SftpAuthParamsSchema = z.object({
	/** Truncated by the agent to 256 chars; never logged. */
	password: z.string().min(1).max(256),
	/** Client address `ip` (v4 or v6) for rate limiting and the activity log. */
	remoteIp: z.string().max(64),
	username: z.string().min(1).max(128),
});
export type SftpAuthParams = z.infer<typeof SftpAuthParamsSchema>;

export const SftpAuthResultSchema = z.discriminatedUnion("ok", [
	z.object({
		/** Session lifetime cap (<= SFTP_SESSION_MAX_SECONDS). */
		maxSessionSeconds: z.number().int().min(60).max(SFTP_SESSION_MAX_SECONDS),
		ok: z.literal(true),
		/** Access of the session: `read` = files.read, `write` = files.write. */
		permissions: z.object({ read: z.literal(true), write: z.boolean() }),
		/** For `sftp.revoke` and the agent's activity events. */
		userId: z.string().min(1).max(128),
	}),
	z.object({
		ok: z.literal(false),
		/** Not shown to the client (which only sees "permission denied"). */
		reason: z.enum([
			"invalid_credentials",
			"wrong_server",
			"no_permission",
			"sftp_disabled",
			"rate_limited",
		]),
	}),
]);
export type SftpAuthResult = z.infer<typeof SftpAuthResultSchema>;

/** `sftp.revoke` params: close the sessions of these users (all sessions when omitted). */
export const SftpRevokeParamsSchema = z.object({
	userIds: z.array(z.string().min(1).max(128)).max(100).optional(),
});
export const SftpRevokeResultSchema = z.object({
	closed: z.number().int().min(0),
});

/** Listener state reported by `sftp.status` and the `health` event. */
export const SftpStatusSchema = z.object({
	/** Null until the host key exists (generated on first enable). */
	hostKeyFingerprint: z.string().regex(SFTP_FINGERPRINT_PATTERN).nullable(),
	listening: z.boolean(),
	port: z.number().int().min(0).max(65_535),
	sessions: z.number().int().min(0),
});
export type SftpStatus = z.infer<typeof SftpStatusSchema>;

// ---------------------------------------------------------------------------
// REST DTOs
// ---------------------------------------------------------------------------

/** `GET /api/account/sftp`: the caller's SFTP credential (never the password). */
export const SftpCredentialDtoSchema = z.object({
	createdAt: z.string().nullable(),
	/** False until the user generated a password. */
	exists: z.boolean(),
	lastUsedAt: z.string().nullable(),
	/** The `<sftpId>` part of every username of this user. */
	sftpId: z.string().nullable(),
});
export type SftpCredentialDto = z.infer<typeof SftpCredentialDtoSchema>;

/** `POST /api/account/sftp`: create or rotate (old password stops working, sessions closed). */
export const SftpCredentialCreatedDtoSchema = z.object({
	credential: SftpCredentialDtoSchema,
	/** Plain password, returned only in this response. */
	password: z.string(),
});
export type SftpCredentialCreatedDto = z.infer<
	typeof SftpCredentialCreatedDtoSchema
>;

/** `GET /api/servers/:id/sftp`: connection details for the caller. */
export const SftpServerInfoDtoSchema = z.object({
	/** Server setting (owner/settings toggles it). */
	enabled: z.boolean(),
	/** Hostname or IP to connect to; null while not deployed. */
	host: z.string().nullable(),
	/** Host key fingerprint from the agent's last report; null when unknown. */
	hostKeyFingerprint: z.string().nullable(),
	port: z.number().int(),
	/** The caller's session would be read-only (no files.write). */
	readOnly: z.boolean(),
	/** Why SFTP is unavailable even if enabled. */
	reason: z
		.enum(["agent_outdated", "hibernated", "no_credential", "plan"])
		.nullable(),
	/** `formatSftpUsername(sftpId, slug)` for the caller; null without a credential. */
	username: z.string().nullable(),
});
export type SftpServerInfoDto = z.infer<typeof SftpServerInfoDtoSchema>;
