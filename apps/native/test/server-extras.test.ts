/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
	type GameServerDto,
	GameServerDtoSchema,
	ServerSocketMessageSchema,
} from "@alchemy/shared/api";
import { TRIAL } from "@alchemy/shared/plans";

import {
	formatFreeHours,
	formatFreeHoursShort,
	publicStatusPath,
	publicStatusUrl,
	showAgentUpdateHint,
	trialBanner,
	trialChip,
} from "../lib/server-extras";

const NOW = Date.parse("2026-10-24T12:00:00.000Z");
const DAY_MS = 86_400_000;

/** A v3-shaped DTO: none of the v4 fields. */
const v3Server = {
	agentConnected: true,
	autoHibernate: { enabled: true, idleMinutes: 30 },
	billing: {
		currentPeriodEnd: null,
		mode: "subscription",
		subscriptionId: null,
	},
	connectAddress: "mc-ab12cd.play.example.com",
	createdAt: "2026-10-01T10:00:00.000Z",
	gameId: "minecraft-java",
	hostname: "mc-ab12cd.play.example.com",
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
	return GameServerDtoSchema.parse({ ...v3Server, ...overrides });
}

describe("free trial", () => {
	test("hours copy rounds down and never over-promises", () => {
		expect(formatFreeHours(20)).toBe("20 hours");
		expect(formatFreeHours(1)).toBe("1 hour");
		expect(formatFreeHours(1.99)).toBe("1.9 hours");
		expect(formatFreeHours(0.75)).toBe("45 minutes");
		expect(formatFreeHours(0.001)).toBe("1 minute");
		expect(formatFreeHours(0)).toBe("no hours");
		expect(formatFreeHours(Number.NaN)).toBe("no hours");
		expect(formatFreeHoursShort(12)).toBe("12 h");
		expect(formatFreeHoursShort(1.55)).toBe("1.5 h");
		expect(formatFreeHoursShort(0.5)).toBe("30 min");
		expect(formatFreeHoursShort(0)).toBe("0 h");
	});

	test("no chip for paid servers and v3 DTOs", () => {
		expect(trialChip(server())).toBeNull();
		expect(trialChip(server({ trial: null }))).toBeNull();
	});

	test("chip tone follows the remaining hours", () => {
		const chip = (hours: number) =>
			trialChip(
				server({
					trial: { deletionScheduledAt: null, freeHoursRemaining: hours },
				})
			);
		expect(chip(TRIAL.freeHours)).toEqual({
			accessibilityLabel: `Free trial, ${TRIAL.freeHours} hours left`,
			label: `Free · ${TRIAL.freeHours} h left`,
			tone: "default",
		});
		expect(chip(1.5)?.tone).toBe("warning");
		expect(chip(0)).toMatchObject({ label: "Free · 0 h left", tone: "danger" });
	});

	test("banner: hours left, low, used up, deletion", () => {
		expect(
			trialBanner({ deletionScheduledAt: null, freeHoursRemaining: 12 }, NOW)
		).toMatchObject({ title: "Free trial", tone: "default" });
		expect(
			trialBanner({ deletionScheduledAt: null, freeHoursRemaining: 1 }, NOW)
		).toMatchObject({ title: "Almost out of free hours", tone: "warning" });
		expect(
			trialBanner({ deletionScheduledAt: null, freeHoursRemaining: 0 }, NOW)
		).toMatchObject({ title: "Free hours used up", tone: "danger" });
		const deletion = trialBanner(
			{
				deletionScheduledAt: new Date(NOW + 3 * DAY_MS).toISOString(),
				freeHoursRemaining: 5,
			},
			NOW
		);
		expect(deletion.tone).toBe("danger");
		expect(deletion.description).toContain("3 days");
		expect(
			trialBanner(
				{ deletionScheduledAt: "not a date", freeHoursRemaining: 5 },
				NOW
			).description
		).toContain(`${TRIAL.deletionWarningDays} days`);
	});
});

describe("agent update hint", () => {
	test("only for outdated agents on running VMs", () => {
		expect(showAgentUpdateHint(server())).toBe(false);
		expect(showAgentUpdateHint(server({ agentOutdated: false }))).toBe(false);
		expect(showAgentUpdateHint(server({ agentOutdated: true }))).toBe(true);
		expect(
			showAgentUpdateHint(server({ agentOutdated: true, status: "hibernated" }))
		).toBe(false);
	});
});

describe("public status link", () => {
	const published = server({
		publicStatus: { enabled: true, publicWake: false, showPlayerNames: false },
		subdomain: "castle",
	});

	test("needs the page enabled and a subdomain", () => {
		expect(publicStatusPath(server())).toBeNull();
		expect(
			publicStatusPath(
				server({
					publicStatus: {
						enabled: false,
						publicWake: false,
						showPlayerNames: false,
					},
					subdomain: "castle",
				})
			)
		).toBeNull();
		expect(
			publicStatusPath(
				server({
					publicStatus: {
						enabled: true,
						publicWake: false,
						showPlayerNames: false,
					},
					subdomain: null,
				})
			)
		).toBeNull();
		expect(publicStatusPath(published)).toBe("/s/castle");
	});

	test("absolute URL only with a valid web URL", () => {
		expect(publicStatusUrl(published, "https://app.example.com/")).toBe(
			"https://app.example.com/s/castle"
		);
		expect(publicStatusUrl(published, "https://example.com/panel")).toBe(
			"https://example.com/panel/s/castle"
		);
		expect(publicStatusUrl(published, undefined)).toBeNull();
		expect(publicStatusUrl(published, "  ")).toBeNull();
		expect(publicStatusUrl(published, "javascript:alert(1)")).toBeNull();
		expect(publicStatusUrl(server(), "https://app.example.com")).toBeNull();
	});
});

describe("v4 compatibility", () => {
	test("v3 DTOs still parse and v4 fields are optional", () => {
		const parsed = server();
		expect(parsed.trial).toBeUndefined();
		expect(parsed.agentOutdated).toBeUndefined();
	});

	test("the backupRecord frame parses, so the socket can ignore it", () => {
		const frame = ServerSocketMessageSchema.safeParse({
			deleted: false,
			record: {
				createdAt: "2026-10-24T12:00:00.000Z",
				createdBy: null,
				error: null,
				id: "b1",
				localVerifiedAt: null,
				location: "remote",
				name: "Nightly",
				remote: { expiresAt: null, uploadedAt: "2026-10-24T12:05:00.000Z" },
				scheduleId: null,
				sha256: null,
				sizeBytes: 1024,
				status: "ready",
			},
			type: "backupRecord",
		});
		expect(frame.success).toBe(true);
	});

	test("unknown frames fail to parse and are dropped", () => {
		expect(
			ServerSocketMessageSchema.safeParse({ type: "from-the-future" }).success
		).toBe(false);
	});
});
