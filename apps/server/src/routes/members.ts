import { randomBytes } from "node:crypto";

import { ownerMemberDto, toInviteDto, toMemberDto } from "@alchemy/db/dto";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import {
	ServerInvite,
	type ServerInviteFields,
} from "@alchemy/db/models/server-invite.model";
import {
	ServerMember,
	type ServerMemberFields,
} from "@alchemy/db/models/server-member.model";
import {
	accessFor,
	CreateInviteInputSchema,
	INVITE_TOKEN_BYTES,
	INVITE_TTL_MS,
	INVITE_WEB_PATH,
	MAX_MEMBERS_PER_SERVER,
	normalizePermissions,
	UpdateMemberInputSchema,
} from "@alchemy/shared/permissions";
import { Hono } from "hono";

import { inviteEmail } from "../lib/email";
import {
	badRequest,
	conflict,
	forbidden,
	notFound,
	tooManyRequests,
} from "../lib/errors";
import { hashToken } from "../lib/tokens";
import { readJson } from "../lib/validate";
import {
	assertAccountScope,
	assertPermission,
	serverFor,
} from "../services/access";
import { logActivity } from "../services/activity";
import { disableChannelsOnRevoke } from "../services/notification-access";
import { disableSchedulesOnRevoke } from "../services/schedule-access";
import { requireUser } from "../services/session";
import { findUserByEmail, findUsers } from "../services/users";
import type { AppDeps, AppEnv } from "../types";

type MemberLean = ServerMemberFields & { _id: { toString: () => string } };
type InviteLean = ServerInviteFields & { _id: { toString: () => string } };

/** Pending, unexpired invites of a server. */
function pendingInviteFilter(serverId: string, now = new Date()) {
	return {
		expiresAt: { $gt: now },
		serverId: toObjectId(serverId),
		status: "pending" as const,
	};
}

/** `GET/POST/PATCH/DELETE /api/servers/:id/members*` (F5). Owner only, except leaving. */
export function createMemberRoutes(deps: AppDeps) {
	const { bus, config } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	app.get("/:id/members", async (c) => {
		const { server, serverId } = await serverFor(c, "owner");
		const [members, invites] = await Promise.all([
			ServerMember.find({ serverId: toObjectId(serverId) })
				.sort({ createdAt: 1 })
				.lean<MemberLean[]>()
				.exec(),
			ServerInvite.find(pendingInviteFilter(serverId))
				.sort({ createdAt: -1 })
				.lean<InviteLean[]>()
				.exec(),
		]);
		const users = await findUsers([
			server.userId,
			...members.map((m) => m.userId),
			...invites.map((i) => i.invitedBy),
		]);
		return c.json({
			invites: invites.map((invite) =>
				toInviteDto(invite, users.get(invite.invitedBy)?.name ?? "Owner")
			),
			members: [
				ownerMemberDto(server, users.get(server.userId) ?? null),
				...members.map((m) => toMemberDto(m, users.get(m.userId) ?? null)),
			],
		});
	});

	app.post("/:id/members/invites", async (c) => {
		const { user } = c.var;
		const { server, serverId } = await serverFor(c, "owner");
		const input = await readJson(c, CreateInviteInputSchema);
		const email = input.email.toLowerCase();
		const permissions = normalizePermissions(input.permissions);
		if (permissions.length === 0) {
			throw badRequest("Grant at least one permission");
		}
		if (email === user.email.toLowerCase()) {
			throw badRequest("You already own this server");
		}
		const wait = deps.limits.invites.take(user.id);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const existingUser = await findUserByEmail(email);
		if (existingUser) {
			if (existingUser.id === server.userId) {
				throw badRequest("That user owns this server");
			}
			const isMember = await ServerMember.exists({
				serverId: toObjectId(serverId),
				userId: existingUser.id,
			}).exec();
			if (isMember) {
				throw conflict("That user is already a member", "already_member");
			}
		}
		const now = new Date();
		// A new invite for the same address replaces (revokes) the old one.
		await ServerInvite.updateMany(
			{ email, serverId: toObjectId(serverId), status: "pending" },
			{ $set: { status: "revoked" } }
		).exec();
		const [members, invites] = await Promise.all([
			ServerMember.countDocuments({ serverId: toObjectId(serverId) }).exec(),
			ServerInvite.countDocuments(pendingInviteFilter(serverId, now)).exec(),
		]);
		if (members + invites >= MAX_MEMBERS_PER_SERVER) {
			throw forbidden(
				`A server can have at most ${MAX_MEMBERS_PER_SERVER} members and pending invites`
			);
		}
		const token = randomBytes(INVITE_TOKEN_BYTES).toString("base64url");
		const invite = await ServerInvite.create({
			email,
			expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
			invitedBy: user.id,
			permissions,
			serverId: toObjectId(serverId),
			status: "pending",
			tokenHash: hashToken(token),
		});
		const inviteUrl = `${config.publicWebUrl}${INVITE_WEB_PATH}/${token}`;
		const emailed = deps.email
			? await deps.email.send(
					inviteEmail({
						inviterName: user.name || user.email,
						serverName: server.name,
						to: email,
						url: inviteUrl,
					})
				)
			: false;
		await logActivity({
			message: `Invited ${email}`,
			metadata: {
				emailed,
				inviteId: invite._id.toString(),
				permissions,
			},
			serverId,
			type: "members.invited",
			userId: user.id,
		});
		return c.json(
			{
				invite: toInviteDto(invite, user.name || user.email, now),
				inviteUrl,
			},
			201
		);
	});

	app.delete("/:id/members/invites/:inviteId", async (c) => {
		const { user } = c.var;
		const { serverId } = await serverFor(c, "owner");
		const inviteId = c.req.param("inviteId");
		if (!isObjectIdString(inviteId)) {
			throw notFound("Invite not found");
		}
		const invite = await ServerInvite.findOneAndUpdate(
			{ _id: inviteId, serverId: toObjectId(serverId), status: "pending" },
			{ $set: { status: "revoked" } },
			{ returnDocument: "after" }
		).exec();
		if (!invite) {
			throw notFound("Invite not found");
		}
		await logActivity({
			message: `Revoked the invite for ${invite.email}`,
			metadata: { inviteId },
			serverId,
			type: "members.invite_revoked",
			userId: user.id,
		});
		return c.json({ ok: true });
	});

	app.patch("/:id/members/:memberId", async (c) => {
		const { user } = c.var;
		const { serverId } = await serverFor(c, "owner");
		const memberId = c.req.param("memberId");
		if (!isObjectIdString(memberId)) {
			throw notFound("Member not found");
		}
		const input = await readJson(c, UpdateMemberInputSchema);
		const permissions = normalizePermissions(input.permissions);
		const member = await ServerMember.findOneAndUpdate(
			{ _id: memberId, serverId: toObjectId(serverId) },
			{ $set: { permissions } },
			{ returnDocument: "after" }
		)
			.lean<MemberLean>()
			.exec();
		if (!member) {
			throw notFound("Member not found");
		}
		const access = accessFor("member", permissions);
		bus.publishAccess(serverId, member.userId, access);
		// v3 H6: schedules the member can no longer run stop now.
		await disableSchedulesOnRevoke(deps, {
			access,
			actorId: user.id,
			serverId,
			userId: member.userId,
		});
		// Their notification channels stop once they no longer manage settings.
		await disableChannelsOnRevoke({
			access,
			actorId: user.id,
			serverId,
			userId: member.userId,
		});
		const users = await findUsers([member.userId]);
		await logActivity({
			message: `Updated permissions of ${users.get(member.userId)?.email ?? "a member"}`,
			metadata: { memberUserId: member.userId, permissions },
			serverId,
			type: "members.updated",
			userId: user.id,
		});
		return c.json(toMemberDto(member, users.get(member.userId) ?? null));
	});

	/** Owner removes a member, or a member leaves (deletes their own row). */
	app.delete("/:id/members/:memberId", async (c) => {
		const { user } = c.var;
		const { access, serverId } = await serverFor(c, null);
		const memberId = c.req.param("memberId");
		if (!isObjectIdString(memberId)) {
			throw notFound("Member not found");
		}
		const member = await ServerMember.findOne({
			_id: memberId,
			serverId: toObjectId(serverId),
		})
			.lean<MemberLean>()
			.exec();
		if (!member) {
			throw notFound("Member not found");
		}
		const leaving = member.userId === user.id;
		if (leaving) {
			assertAccountScope(c.var.principal?.scope, "leave a server");
		} else {
			assertPermission(access, "owner");
		}
		await ServerMember.deleteOne({ _id: member._id }).exec();
		bus.publishAccess(serverId, member.userId, null);
		await disableSchedulesOnRevoke(deps, {
			access: null,
			actorId: user.id,
			serverId,
			userId: member.userId,
		});
		await disableChannelsOnRevoke({
			access: null,
			actorId: user.id,
			serverId,
			userId: member.userId,
		});
		const users = await findUsers([member.userId]);
		await logActivity({
			message: leaving
				? `${users.get(member.userId)?.email ?? "A member"} left the server`
				: `Removed ${users.get(member.userId)?.email ?? "a member"}`,
			metadata: { memberUserId: member.userId },
			serverId,
			type: leaving ? "members.left" : "members.removed",
			userId: user.id,
		});
		return c.json({ ok: true });
	});

	return app;
}
