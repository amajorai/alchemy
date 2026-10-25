/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { type GameServerDto, GameServerDtoSchema } from "@alchemy/shared/api";
import {
	type BackupRecordDto,
	BackupsResponseSchema,
} from "@alchemy/shared/backups-offsite";

import {
	type BackupActionContext,
	BackupStatusTracker,
	backupErrorMessage,
	backupNameToSend,
	backupRowActions,
	canManageBackups,
	defaultBackupName,
	deleteConfirmation,
	downloadTarget,
	LEGACY_OFFSITE_SUMMARY,
	parseBackupRecord,
	parseBackups,
	restoreConfirmation,
	scheduleTag,
	serverChangingState,
} from "../lib/backups";

const baseServer = {
	agentConnected: true,
	autoHibernate: { enabled: true, idleMinutes: 30 },
	billing: {
		currentPeriodEnd: null,
		mode: "subscription",
		subscriptionId: null,
	},
	connectAddress: "mc.example.com",
	createdAt: "2026-10-01T10:00:00.000Z",
	gameId: "minecraft-java",
	hostname: "mc.example.com",
	id: "s1",
	ipv4: "1.2.3.4",
	ipv6: null,
	lastSeenAt: null,
	location: "fsn1",
	name: "SMP",
	planId: "ember",
	powerState: "running",
	slug: "mc-ab12cd",
	status: "active",
	statusMessage: null,
	updatedAt: "2026-10-01T10:00:00.000Z",
	variables: {},
} as const;

function server(overrides: Partial<GameServerDto> = {}): GameServerDto {
	return GameServerDtoSchema.parse({ ...baseServer, ...overrides });
}

function record(overrides: Partial<BackupRecordDto> = {}): BackupRecordDto {
	return {
		createdAt: "2026-10-20T10:00:00.000Z",
		createdBy: { id: "u1", name: "Ada" },
		error: null,
		id: "b1",
		localVerifiedAt: "2026-10-24T10:00:00.000Z",
		location: "local",
		name: "Before update",
		remote: null,
		scheduleId: null,
		sha256: null,
		sizeBytes: 1024,
		status: "ready",
		...overrides,
	};
}

const OFFSITE_ON = {
	enabled: true,
	reason: null,
	retentionDays: 30,
	slots: 3,
	slotsUsed: 1,
} as const;

const IDLE: BackupActionContext = {
	offsiteFeature: true,
	restoreRunning: false,
	serverBusy: false,
};

describe("parseBackups", () => {
	test("a v4 response parses with the shared schema, newest first", () => {
		const body = {
			agentOnline: true,
			backups: [
				record({ createdAt: "2026-10-01T00:00:00.000Z", id: "old" }),
				record({
					createdAt: "2026-10-22T00:00:00.000Z",
					id: "new",
					location: "both",
					remote: { expiresAt: null, uploadedAt: "2026-10-22T00:05:00.000Z" },
				}),
			],
			offsite: OFFSITE_ON,
		};
		expect(BackupsResponseSchema.safeParse(body).success).toBe(true);
		const view = parseBackups(body);
		expect(view.backups.map((b) => b.id)).toEqual(["new", "old"]);
		expect(view.offsite).toEqual(OFFSITE_ON);
		expect(view.agentOnline).toBe(true);
	});

	test("tolerates a v3 API without location fields or offsite summary", () => {
		const view = parseBackups({
			backups: [
				{
					createdAt: Date.parse("2026-10-20T10:00:00.000Z"),
					id: "b1",
					name: "Nightly",
					scheduleId: "sch1",
					sizeBytes: 2048,
					status: "ready",
				},
				{ createdAt: 1, id: "b2", sizeBytes: 5, status: "creating" },
			],
		});
		expect(view.agentOnline).toBe(true);
		expect(view.offsite).toEqual(LEGACY_OFFSITE_SUMMARY);
		expect(view.backups).toHaveLength(2);
		const [first, second] = view.backups;
		expect(first).toMatchObject({
			createdAt: "2026-10-20T10:00:00.000Z",
			createdBy: null,
			location: "local",
			name: "Nightly",
			remote: null,
			scheduleId: "sch1",
		});
		// A missing name falls back to the id.
		expect(second?.name).toBe("b2");
		expect(second?.status).toBe("creating");
		// Every parsed record satisfies the shared DTO schema.
		expect(BackupsResponseSchema.safeParse(view).success).toBe(true);
	});

	test("drops malformed items and survives garbage bodies", () => {
		const view = parseBackups({
			backups: [null, 42, { name: "no id" }, record({ id: "ok" })],
		});
		expect(view.backups.map((b) => b.id)).toEqual(["ok"]);
		expect(parseBackups(null).backups).toEqual([]);
		expect(parseBackups("nope").offsite).toEqual(LEGACY_OFFSITE_SUMMARY);
		expect(parseBackupRecord({ id: "" })).toBeNull();
	});

	test("unknown status and location values degrade to safe defaults", () => {
		const parsed = parseBackupRecord({
			createdAt: "not a date",
			id: "b9",
			location: "moon",
			status: "teleporting",
		});
		expect(parsed).toMatchObject({
			createdAt: new Date(0).toISOString(),
			location: "local",
			status: "ready",
		});
	});
});

describe("permission gating", () => {
	test("owners and pre-v2 DTOs see backups", () => {
		expect(canManageBackups(server())).toBe(true);
		expect(
			canManageBackups(server({ access: { permissions: [], role: "owner" } }))
		).toBe(true);
	});

	test("members need the backups permission", () => {
		expect(
			canManageBackups(
				server({
					access: { permissions: ["console.read", "power"], role: "member" },
				})
			)
		).toBe(false);
		expect(
			canManageBackups(
				server({ access: { permissions: ["backups"], role: "member" } })
			)
		).toBe(true);
	});
});

describe("row actions", () => {
	const view = { agentOnline: true, offsite: OFFSITE_ON };

	test("a ready local backup can be restored, copied offsite and deleted", () => {
		const actions = backupRowActions(record(), view, IDLE);
		expect(actions).toEqual({
			copyOffsite: true,
			delete: true,
			download: false,
			restore: true,
			restoreDisabledReason: null,
		});
	});

	test("copy offsite needs the catalog feature, a free slot and a local-only copy", () => {
		expect(
			backupRowActions(record(), view, { ...IDLE, offsiteFeature: false })
				.copyOffsite
		).toBe(false);
		expect(
			backupRowActions(
				record(),
				{ ...view, offsite: { ...OFFSITE_ON, slotsUsed: 3 } },
				IDLE
			).copyOffsite
		).toBe(false);
		expect(
			backupRowActions(record({ location: "both" }), view, IDLE).copyOffsite
		).toBe(false);
		expect(
			backupRowActions(
				record(),
				{ ...view, offsite: LEGACY_OFFSITE_SUMMARY },
				IDLE
			).copyOffsite
		).toBe(false);
	});

	test("download only for offsite copies", () => {
		expect(
			backupRowActions(record({ location: "remote" }), view, IDLE).download
		).toBe(true);
		expect(
			backupRowActions(record({ location: "both" }), view, IDLE).download
		).toBe(true);
		expect(
			backupRowActions(record({ location: "both" }), view, {
				...IDLE,
				offsiteFeature: false,
			}).download
		).toBe(false);
	});

	test("restore is disabled while the server changes state or the agent is away", () => {
		const busy = backupRowActions(record(), view, {
			...IDLE,
			serverBusy: true,
		});
		expect(busy.restore).toBe(false);
		expect(busy.restoreDisabledReason).toContain("changing state");
		const asleep = backupRowActions(
			record({ location: "remote" }),
			{ ...view, agentOnline: false },
			IDLE
		);
		expect(asleep.restore).toBe(false);
		expect(asleep.restoreDisabledReason).toContain("Wake");
		expect(
			backupRowActions(record(), view, { ...IDLE, restoreRunning: true })
				.restore
		).toBe(false);
		const creating = backupRowActions(
			record({ status: "creating" }),
			view,
			IDLE
		);
		expect(creating.restore).toBe(false);
		expect(creating.delete).toBe(false);
	});

	test("server state transitions block restores", () => {
		expect(serverChangingState(server(), "running")).toBe(false);
		expect(serverChangingState(server(), "crashed")).toBe(false);
		expect(serverChangingState(server(), "starting")).toBe(true);
		expect(serverChangingState(server(), "stopping")).toBe(true);
		expect(serverChangingState(server({ status: "waking" }), null)).toBe(true);
		expect(serverChangingState(server({ status: "hibernated" }), null)).toBe(
			false
		);
	});
});

describe("copy and helpers", () => {
	test("default name and trimming", () => {
		const at = new Date(2026, 9, 25, 9, 5);
		expect(defaultBackupName(at)).toBe("Mobile 2026-10-25 09:05");
		expect(backupNameToSend("   ", at)).toBe("Mobile 2026-10-25 09:05");
		expect(backupNameToSend("  Before 1.21 ", at)).toBe("Before 1.21");
		expect(backupNameToSend("x".repeat(150), at)).toHaveLength(100);
	});

	test("confirmations name the backup", () => {
		expect(restoreConfirmation(record()).title).toBe(
			'Restore "Before update"?'
		);
		expect(deleteConfirmation(record({ location: "both" })).message).toContain(
			"offsite copy"
		);
		expect(scheduleTag(record({ scheduleId: "s" }))).toBe("Scheduled");
		expect(scheduleTag(record())).toBeNull();
	});

	test("maps disk_full and agent_outdated", () => {
		expect(backupErrorMessage({ code: "disk_full", message: "x" })).toContain(
			"disk is full"
		);
		expect(
			backupErrorMessage(
				Object.assign(new Error("raw"), { code: "agent_outdated" })
			)
		).toContain("newer server agent");
		expect(
			backupErrorMessage(Object.assign(new Error("Plain"), { code: "other" }))
		).toBe("Plain");
		expect(backupErrorMessage(null)).toBe("Something went wrong");
	});

	test("downloadTarget only accepts a followed redirect", () => {
		const api = "https://api.example.com/api/servers/s1/backups/b1/download";
		const s3 =
			"https://bucket.s3.example.com/game-backups/s1/b1.tar.gz?X-Amz=1";
		expect(downloadTarget(api, 200, s3)).toBe(s3);
		expect(downloadTarget(api, 200, api)).toBeNull();
		expect(downloadTarget(api, 409, s3)).toBeNull();
		expect(downloadTarget(api, 200, "")).toBeNull();
		expect(downloadTarget(api, 200, "javascript:alert(1)")).toBeNull();
	});

	test("status tracker reports appearances and changes only", () => {
		const tracker = new BackupStatusTracker();
		expect(tracker.changed("b1", "creating")).toBe(true);
		expect(tracker.changed("b1", "creating")).toBe(false);
		expect(tracker.changed("b1", "ready")).toBe(true);
	});
});
