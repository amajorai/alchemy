import { randomBytes, randomInt } from "node:crypto";
import { connectHost } from "@alchemy/db/dto";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import {
	SftpCredential,
	type SftpCredentialFields,
} from "@alchemy/db/models/sftp-credential.model";
import type { ServerAccess } from "@alchemy/shared/permissions";
import { hasPermission } from "@alchemy/shared/permissions";
import { getPlan, serverLimits } from "@alchemy/shared/plans";
import {
	formatSftpUsername,
	parseSftpUsername,
	SFTP_AUTH_REQUESTS_PER_MINUTE,
	SFTP_ID_ALPHABET,
	SFTP_ID_LENGTH,
	SFTP_PASSWORD_BYTES,
	SFTP_PORT,
	SFTP_SESSION_MAX_SECONDS,
	type SftpAuthParams,
	type SftpAuthResult,
	type SftpCredentialCreatedDto,
	type SftpCredentialDto,
	type SftpServerInfoDto,
} from "@alchemy/shared/sftp";
import { conflict } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import { TokenBucketLimiter } from "../lib/rate-limit";
import { sftpActive } from "../lib/runtime-config";
import type { TunnelHub } from "../tunnel/hub";
import { listAccessibleServers, resolveAccess } from "./access";
import { logActivity } from "./activity";

const log = createLogger("sftp");

const MAX_ID_ATTEMPTS = 5;
/** Activity entries for successful logins: at most one per user, server and window. */
const LOGIN_ACTIVITY_WINDOW_MS = 10 * 60_000;

const iso = (date: Date | null | undefined): string | null =>
	date ? new Date(date).toISOString() : null;

function randomSftpId(): string {
	let id = "";
	for (let index = 0; index < SFTP_ID_LENGTH; index += 1) {
		id += SFTP_ID_ALPHABET[randomInt(SFTP_ID_ALPHABET.length)];
	}
	return id;
}

export function toSftpCredentialDto(
	credential: SftpCredentialFields | null
): SftpCredentialDto {
	return credential
		? {
				createdAt: iso(credential.createdAt),
				exists: true,
				lastUsedAt: iso(credential.lastUsedAt),
				sftpId: credential.sftpId,
			}
		: { createdAt: null, exists: false, lastUsedAt: null, sftpId: null };
}

/** Whether the server's plan allows SFTP (trials do not). */
export function planAllowsSftp(
	server: Pick<GameServerDoc, "planId" | "trial">
): boolean {
	const plan = getPlan(server.planId);
	return plan ? serverLimits(plan, Boolean(server.trial?.active)).sftp : false;
}

/**
 * SFTP (v4 F9): per-user credentials (argon2id hashes), the `sftp.auth`
 * agent request, and closing sessions when access changes.
 */
export class SftpService {
	private readonly hub: Pick<TunnelHub, "call" | "hasFeature" | "isConnected">;
	private readonly dnsZone: string | null;
	private readonly limiter = new TokenBucketLimiter({
		capacity: SFTP_AUTH_REQUESTS_PER_MINUTE,
		refillPerSecond: SFTP_AUTH_REQUESTS_PER_MINUTE / 60,
	});
	private readonly loginActivity = new Map<string, number>();

	constructor(options: {
		dnsZone: string | null;
		hub: Pick<TunnelHub, "call" | "hasFeature" | "isConnected">;
	}) {
		this.hub = options.hub;
		this.dnsZone = options.dnsZone;
	}

	async credential(userId: string): Promise<SftpCredentialDto> {
		const credential = await SftpCredential.findOne({ userId })
			.lean<SftpCredentialFields>()
			.exec();
		return toSftpCredentialDto(credential);
	}

	/** Create or rotate the user's password (returned once); open sessions are closed. */
	async rotate(userId: string): Promise<SftpCredentialCreatedDto> {
		const password = randomBytes(SFTP_PASSWORD_BYTES).toString("base64url");
		const passwordHash = await Bun.password.hash(password, {
			algorithm: "argon2id",
		});
		const existing = await SftpCredential.findOne({ userId }).exec();
		let saved: SftpCredentialFields | null = null;
		if (existing) {
			existing.passwordHash = passwordHash;
			existing.lastUsedAt = null;
			saved = (await existing.save()).toObject();
		} else {
			for (let attempt = 0; attempt < MAX_ID_ATTEMPTS && !saved; attempt += 1) {
				try {
					saved = (
						await SftpCredential.create({
							passwordHash,
							sftpId: randomSftpId(),
							userId,
						})
					).toObject();
				} catch (error) {
					if ((error as { code?: number }).code !== 11_000) {
						throw error;
					}
					if (await SftpCredential.exists({ userId }).exec()) {
						// A concurrent create won; rotate it instead.
						return await this.rotate(userId);
					}
				}
			}
		}
		if (!saved) {
			throw conflict("Could not allocate an SFTP id, please retry");
		}
		await this.revokeUser(userId);
		return { credential: toSftpCredentialDto(saved), password };
	}

	async remove(userId: string): Promise<void> {
		await SftpCredential.deleteOne({ userId }).exec();
		await this.revokeUser(userId);
	}

	/** Close the user's SFTP sessions on every connected server they can access. */
	async revokeUser(userId: string): Promise<number> {
		const servers = await listAccessibleServers(userId);
		let closed = 0;
		for (const { server } of servers) {
			closed += await this.revoke(server._id.toString(), [userId]);
		}
		return closed;
	}

	/** `sftp.revoke` on one server (no-op without a connected "sftp" agent). */
	async revoke(serverId: string, userIds?: string[]): Promise<number> {
		if (!this.hub.hasFeature(serverId, "sftp")) {
			return 0;
		}
		try {
			const result = await this.hub.call(
				serverId,
				"sftp.revoke",
				userIds ? { userIds } : {}
			);
			return result.closed;
		} catch (error) {
			log.warn("sftp.revoke failed", { error: errorMessage(error), serverId });
			return 0;
		}
	}

	/** Answer the `sftp.auth` agent request of `serverId`'s tunnel. */
	async authenticate(
		serverId: string,
		params: SftpAuthParams,
		now = Date.now()
	): Promise<SftpAuthResult> {
		if (this.limiter.take(serverId) > 0) {
			return { ok: false, reason: "rate_limited" };
		}
		const parsed = parseSftpUsername(params.username);
		if (!parsed) {
			return { ok: false, reason: "invalid_credentials" };
		}
		const server = await GameServer.findById(serverId).exec();
		if (!server || server.status === "deleted") {
			return { ok: false, reason: "wrong_server" };
		}
		if (parsed.slug !== server.slug) {
			return { ok: false, reason: "wrong_server" };
		}
		const credential = await SftpCredential.findOne({ sftpId: parsed.sftpId })
			.lean<SftpCredentialFields & { _id: unknown }>()
			.exec();
		const valid = credential
			? await Bun.password.verify(params.password, credential.passwordHash)
			: false;
		if (!(credential && valid)) {
			return { ok: false, reason: "invalid_credentials" };
		}
		if (!(server.sftpEnabled && planAllowsSftp(server))) {
			return { ok: false, reason: "sftp_disabled" };
		}
		const access = await resolveAccess(server, credential.userId);
		if (!(access && hasPermission(access, "files.read"))) {
			return { ok: false, reason: "no_permission" };
		}
		const write = hasPermission(access, "files.write");
		await SftpCredential.updateOne(
			{ userId: credential.userId },
			{ $set: { lastUsedAt: new Date(now) } }
		).exec();
		const activityKey = `${serverId}:${credential.userId}`;
		if (
			now - (this.loginActivity.get(activityKey) ?? 0) >
			LOGIN_ACTIVITY_WINDOW_MS
		) {
			this.loginActivity.set(activityKey, now);
			await logActivity({
				actorType: "sftp",
				message: `SFTP login (${write ? "read/write" : "read-only"}) from ${params.remoteIp || "unknown address"}`,
				metadata: { remoteIp: params.remoteIp, write },
				serverId,
				type: "sftp.login",
				userId: credential.userId,
			});
		}
		return {
			maxSessionSeconds: SFTP_SESSION_MAX_SECONDS,
			ok: true,
			permissions: { read: true, write },
			userId: credential.userId,
		};
	}

	/** `GET /api/servers/:id/sftp` for the caller. */
	async serverInfo(
		server: GameServerDoc,
		access: ServerAccess,
		userId: string
	): Promise<SftpServerInfoDto> {
		const credential = await SftpCredential.findOne({ userId })
			.lean<SftpCredentialFields>()
			.exec();
		const serverId = server._id.toString();
		const features = server.agent?.features ?? [];
		let reason: SftpServerInfoDto["reason"] = null;
		if (!planAllowsSftp(server)) {
			reason = "plan";
		} else if (
			server.status === "hibernated" ||
			server.status === "hibernating" ||
			server.status === "suspended"
		) {
			reason = "hibernated";
		} else if (
			this.hub.isConnected(serverId)
				? !this.hub.hasFeature(serverId, "sftp")
				: !features.includes("sftp")
		) {
			reason = "agent_outdated";
		} else if (!credential) {
			reason = "no_credential";
		}
		return {
			enabled: Boolean(server.sftpEnabled) && sftpActive(server, ["sftp"]),
			host: connectHost(server, { dnsZone: this.dnsZone }),
			hostKeyFingerprint: server.agent?.sftpFingerprint ?? null,
			port: SFTP_PORT,
			readOnly: !hasPermission(access, "files.write"),
			reason,
			username: credential
				? formatSftpUsername(credential.sftpId, server.slug)
				: null,
		};
	}
}
