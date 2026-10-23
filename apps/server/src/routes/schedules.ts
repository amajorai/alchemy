import { toScheduleDto } from "@alchemy/db/dto";
import { isObjectIdString, toObjectId } from "@alchemy/db/ids";
import { Schedule, type ScheduleDoc } from "@alchemy/db/models/schedule.model";
import type { ServerAccess } from "@alchemy/shared/permissions";
import {
	CreateScheduleInputSchema,
	MAX_SCHEDULES_PER_SERVER,
	requiredStepPermissions,
	type ScheduleStep,
	UpdateScheduleInputSchema,
} from "@alchemy/shared/schedules";
import { Hono } from "hono";

import { badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { readJson } from "../lib/validate";
import { nextRun, validateCron } from "../scheduler/cron";
import { assertPermission, serverFor } from "../services/access";
import { logActivity } from "../services/activity";
import {
	creatorAccess,
	creatorMayRun,
	publishSchedules,
} from "../services/schedule-access";
import { requireUser } from "../services/session";
import { findUser, findUsers } from "../services/users";
import type { AppDeps, AppEnv } from "../types";

/** Next fire time for a stored/edited schedule (null while disabled). */
export function computeNextRunAt(
	schedule: { cron: string; enabled: boolean; timezone: string },
	now = new Date()
): Date | null {
	return schedule.enabled
		? nextRun(schedule.cron, schedule.timezone, now)
		: null;
}

function assertValidCron(cron: string, timezone: string): void {
	const problem = validateCron(cron, timezone);
	if (problem) {
		throw badRequest(problem, [{ message: problem, path: "cron" }]);
	}
}

/** 403 unless `access` holds every permission the steps exercise. */
export function assertStepPermissions(
	access: ServerAccess,
	steps: readonly ScheduleStep[]
): void {
	for (const permission of requiredStepPermissions(steps)) {
		assertPermission(access, permission);
	}
}

/**
 * F2: scheduled tasks CRUD + run now. Permission `schedules`, plus the
 * permissions of the steps on create / update / run now.
 */
export function createScheduleRoutes(deps: AppDeps) {
	const { bus } = deps;
	const app = new Hono<AppEnv>();
	app.use("*", requireUser(deps));

	const publish = (doc: ScheduleDoc) => publishSchedules(bus, [doc]);
	/** DTO with the creator resolved (v3 H6). */
	const dto = async (doc: ScheduleDoc) =>
		toScheduleDto(doc, await findUser(doc.userId));

	const loadSchedule = async (serverId: string, scheduleId: string) => {
		if (!isObjectIdString(scheduleId)) {
			throw notFound("Schedule not found");
		}
		const schedule = await Schedule.findOne({
			_id: scheduleId,
			serverId: toObjectId(serverId),
		}).exec();
		if (!schedule) {
			throw notFound("Schedule not found");
		}
		return schedule;
	};

	app.get("/:id/schedules", async (c) => {
		const { serverId } = await serverFor(c, "schedules");
		const schedules = await Schedule.find({ serverId: toObjectId(serverId) })
			.sort({ createdAt: 1 })
			.exec();
		const creators = await findUsers(schedules.map((s) => s.userId));
		return c.json({
			schedules: schedules.map((s) =>
				toScheduleDto(s, creators.get(s.userId) ?? null)
			),
		});
	});

	app.post("/:id/schedules", async (c) => {
		const { user } = c.var;
		const { access, server, serverId } = await serverFor(c, "schedules");
		if (server.desiredState === "deleted") {
			throw conflict("This server is being deleted", "invalid_state");
		}
		const input = await readJson(c, CreateScheduleInputSchema);
		assertStepPermissions(access, input.steps);
		assertValidCron(input.cron, input.timezone);
		const count = await Schedule.countDocuments({
			serverId: toObjectId(serverId),
		}).exec();
		if (count >= MAX_SCHEDULES_PER_SERVER) {
			throw forbidden(
				`A server can have at most ${MAX_SCHEDULES_PER_SERVER} schedules`
			);
		}
		const schedule = await Schedule.create({
			...input,
			nextRunAt: computeNextRunAt(input),
			serverId: toObjectId(serverId),
			userId: user.id,
		});
		await publish(schedule);
		await logActivity({
			message: `Schedule "${schedule.name}" created`,
			metadata: { scheduleId: schedule._id.toString() },
			serverId,
			type: "schedule.created",
			userId: user.id,
		});
		return c.json(await dto(schedule), 201);
	});

	app.patch("/:id/schedules/:scheduleId", async (c) => {
		const { user } = c.var;
		const { access, server, serverId } = await serverFor(c, "schedules");
		const schedule = await loadSchedule(serverId, c.req.param("scheduleId"));
		const input = await readJson(c, UpdateScheduleInputSchema);
		// Stored steps count too: re-enabling or re-timing a schedule re-arms
		// steps someone else may have written.
		assertStepPermissions(access, input.steps ?? schedule.steps);
		const next = {
			cron: input.cron ?? schedule.cron,
			enabled: input.enabled ?? schedule.enabled,
			timezone: input.timezone ?? schedule.timezone,
		};
		if (input.cron !== undefined || input.timezone !== undefined) {
			assertValidCron(next.cron, next.timezone);
		}
		const set: Record<string, unknown> = {
			...Object.fromEntries(
				Object.entries(input).filter(([, value]) => value !== undefined)
			),
			nextRunAt: computeNextRunAt(next),
		};
		// v3 H6: a schedule disabled because its creator lost permissions is
		// re-armed by the editor (who holds them, checked above): they become
		// its creator, so its runs are checked against their access.
		if (
			schedule.userId !== user.id &&
			next.enabled &&
			!creatorMayRun(
				await creatorAccess(server, schedule.userId),
				input.steps ?? schedule.steps
			)
		) {
			set.userId = user.id;
		}
		const updated = await Schedule.findOneAndUpdate(
			{ _id: schedule._id },
			{ $set: set },
			{ returnDocument: "after" }
		).exec();
		if (!updated) {
			throw notFound("Schedule not found");
		}
		await publish(updated);
		await logActivity({
			message: `Schedule "${updated.name}" updated`,
			metadata: {
				changed: Object.keys(input),
				scheduleId: updated._id.toString(),
			},
			serverId,
			type: "schedule.updated",
			userId: user.id,
		});
		return c.json(await dto(updated));
	});

	app.delete("/:id/schedules/:scheduleId", async (c) => {
		const { user } = c.var;
		const { serverId } = await serverFor(c, "schedules");
		const schedule = await loadSchedule(serverId, c.req.param("scheduleId"));
		const now = new Date();
		const deleted = await Schedule.findOneAndDelete({
			_id: schedule._id,
			$or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
		}).exec();
		if (!deleted) {
			throw conflict(
				"This schedule is running; delete it once the run finished",
				"busy"
			);
		}
		await logActivity({
			message: `Schedule "${deleted.name}" deleted`,
			metadata: { scheduleId: deleted._id.toString() },
			serverId,
			type: "schedule.deleted",
			userId: user.id,
		});
		return c.json({ ok: true });
	});

	app.post("/:id/schedules/:scheduleId/run", async (c) => {
		const { user } = c.var;
		const { access, serverId } = await serverFor(c, "schedules");
		const schedule = await loadSchedule(serverId, c.req.param("scheduleId"));
		assertStepPermissions(access, schedule.steps);
		const running = await deps.scheduler.runNow(
			schedule._id.toString(),
			user.id
		);
		return c.json(await dto(running));
	});

	return app;
}
