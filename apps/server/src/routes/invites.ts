import { inviteStatus } from "@alchemy/db/dto";
import { GameServer } from "@alchemy/db/models/game-server.model";
import {
	ServerInvite,
	type ServerInviteFields,
} from "@alchemy/db/models/server-invite.model";
import { ServerMember } from "@alchemy/db/models/server-member.model";
import { accessFor, normalizePermissions } from "@alchemy/shared/permissions";
import { Hono } from "hono";

import { ApiHttpError, forbidden } from "../lib/errors";
import { hashToken } from "../lib/tokens";
import { logActivity } from "../services/activity";
import { requireUser } from "../services/session";
import { findUser } from "../services/users";
import type { AppDeps, AppEnv, SessionUser } from "../types";

const TOKEN = /^[A-Za-z0-9_-]{20,128}$/;

type InviteLean = ServerInviteFields & { _id: { toString: () => string } };

const invalid = (message = "This invite link is not valid") =>
	new ApiHttpError(404, "invite_invalid", message);
const gone = (message: string) =>
	new ApiHttpError(410, "invite_invalid", message);

async function findInvite(token: string): Promise<InviteLean> {
	if (!TOKEN.test(token)) {
		throw invalid();
	}
	const invite = await ServerInvite.findOne({ tokenHash: hashToken(token) })
		.lean<InviteLean>()
		.exec();
	if (!invite) {
		throw invalid();
	}
	return invite;
}

/** Throw unless `user` may accept the pending `invite` (status, server, email). */
async function assertAcceptable(
	invite: InviteLean,
	user: SessionUser
): Promise<void> {
	const status = inviteStatus(invite);
	if (status === "revoked") {
		throw gone("This invite was revoked");
	}
	if (status === "expired") {
		throw gone("This invite has expired");
	}
	const server = await GameServer.findById(invite.serverId)
		.select({ status: 1, userId: 1 })
		.lean()
		.exec();
	if (!server || server.status === "deleted") {
		throw gone("This server no longer exists");
	}
	if (server.userId === user.id) {
		throw forbidden("You own this server");
	}
	if (user.email.trim().toLowerCase() !== invite.email) {
		throw forbidden("This invite was sent to a different email");
	}
	// Always: without proof of the address, anyone holding the link could
	// sign up as the invitee (whatever the global sign-in policy is).
	if (!user.emailVerified) {
		throw forbidden("Verify your email address to accept this invite");
	}
}

/** `GET /api/invites/:token` + `POST /api/invites/:token/accept` (F5). */
export function createInviteRoutes(deps: AppDeps) {
	const { bus } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:token", async (c) => {
		const invite = await findInvite(c.req.param("token"));
		const server = await GameServer.findById(invite.serverId)
			.select({ gameId: 1, name: 1, status: 1 })
			.lean()
			.exec();
		if (!server || server.status === "deleted") {
			throw gone("This server no longer exists");
		}
		const inviter = await findUser(invite.invitedBy);
		const status = inviteStatus(invite);
		if (status === "revoked" || status === "expired") {
			throw new ApiHttpError(
				410,
				"invite_invalid",
				status === "revoked"
					? "This invite was revoked"
					: "This invite has expired",
				{ status }
			);
		}
		return c.json({
			email: invite.email,
			expiresAt: new Date(invite.expiresAt).toISOString(),
			gameId: server.gameId,
			invitedBy: inviter?.name ?? "The owner",
			permissions: normalizePermissions(invite.permissions),
			serverName: server.name,
			status,
		});
	});

	app.post("/:token/accept", async (c) => {
		const { user } = c.var;
		const invite = await findInvite(c.req.param("token"));
		const serverId = invite.serverId.toString();
		if (invite.status === "accepted") {
			if (invite.acceptedBy === user.id) {
				return c.json({ serverId });
			}
			throw gone("This invite was already accepted");
		}
		await assertAcceptable(invite, user);
		const now = new Date();
		// Claim the invite atomically: only one request can flip it to accepted.
		const claimed = await ServerInvite.findOneAndUpdate(
			{ _id: invite._id, expiresAt: { $gt: now }, status: "pending" },
			{ $set: { acceptedAt: now, acceptedBy: user.id, status: "accepted" } },
			{ returnDocument: "after" }
		).exec();
		if (!claimed) {
			throw gone("This invite is no longer valid");
		}
		const permissions = normalizePermissions(invite.permissions);
		await ServerMember.updateOne(
			{ serverId: invite.serverId, userId: user.id },
			{
				$set: { permissions },
				$setOnInsert: { invitedBy: invite.invitedBy },
			},
			{ upsert: true }
		).exec();
		bus.publishAccess(serverId, user.id, accessFor("member", permissions));
		await logActivity({
			message: `${user.email} accepted the invite`,
			metadata: { inviteId: invite._id.toString(), permissions },
			serverId,
			type: "members.accepted",
			userId: user.id,
		});
		return c.json({ serverId });
	});

	return app;
}
