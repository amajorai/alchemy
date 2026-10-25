import { describe, expect, test } from "bun:test";

import type {
	WakeRequest,
	WakeResponse,
	WakerAssignment,
} from "@alchemy/shared/waker";
import { WAKER_TEXT } from "@alchemy/shared/waker";

import { concatBytes } from "../src/bytes";
import {
	buildHandshake,
	buildLoginStart,
	JAVA_DISABLED_TEXT,
	javaDisconnectText,
	javaMotdText,
	javaPacket,
	legacyPingReply,
	MinecraftJavaSession,
	parseJavaPacket,
	readJavaString,
} from "../src/protocols/minecraft-java";
import {
	bedrockMotd,
	buildUnconnectedPing,
	handleRaknetDatagram,
	parsePong,
} from "../src/protocols/raknet";
import {
	connectRejectReply,
	parseConnectReject,
} from "../src/protocols/source";
import { AssignmentRegistry } from "../src/registry";
import { ASLEEP_MOTD, disabledText } from "../src/texts";
import { disabledReasonOf, Waker } from "../src/waker";

const javaLogin = (session: MinecraftJavaSession): string => {
	const step = session.push(
		concatBytes([
			buildHandshake("play.example.com", 25_565, 2),
			buildLoginStart("Steve"),
		])
	);
	const packet = parseJavaPacket(step.replies[0] as Uint8Array);
	return JSON.parse(readJavaString(packet?.payload as Uint8Array)).text;
};

const javaStatus = (session: MinecraftJavaSession): string => {
	const step = session.push(
		concatBytes([
			buildHandshake("play.example.com", 25_565, 1),
			javaPacket(0x00, new Uint8Array()),
		])
	);
	const packet = parseJavaPacket(step.replies[0] as Uint8Array);
	return JSON.parse(readJavaString(packet?.payload as Uint8Array)).description
		.text;
};

describe("disabled reasons (v4 F10)", () => {
	test("texts per reason", () => {
		expect(disabledText("trial_exhausted")).toBe(WAKER_TEXT.trialExhausted);
		for (const reason of ["auto_wake_off", "billing", "suspended"] as const) {
			expect(disabledText(reason)).toBe(WAKER_TEXT.wakeDisabled);
		}
	});

	test("java: the disconnect and the MOTD say why a server stays asleep", () => {
		const trial = new MinecraftJavaSession({
			disabledReason: "trial_exhausted",
			maxPlayers: 20,
			state: "disabled",
		});
		expect(javaLogin(trial)).toBe(WAKER_TEXT.trialExhausted);
		const statusSession = new MinecraftJavaSession({
			disabledReason: "trial_exhausted",
			maxPlayers: 20,
			state: "disabled",
		});
		expect(javaStatus(statusSession)).toBe(
			`${ASLEEP_MOTD}\n${WAKER_TEXT.trialExhausted}`
		);
		expect(
			javaLogin(
				new MinecraftJavaSession({
					disabledReason: "billing",
					maxPlayers: 20,
					state: "disabled",
				})
			)
		).toBe(WAKER_TEXT.wakeDisabled);
	});

	test("java: without a reason (older control planes) the v2 texts stay", () => {
		expect(javaDisconnectText("disabled")).toBe(JAVA_DISABLED_TEXT);
		expect(javaMotdText({ maxPlayers: 1, state: "disabled" })).toBe(
			WAKER_TEXT.javaMotd
		);
		// A reason on a non-disabled server is ignored.
		expect(javaDisconnectText("hibernated", "trial_exhausted")).toBe(
			WAKER_TEXT.javaDisconnect
		);
		expect(
			javaMotdText({
				disabledReason: "trial_exhausted",
				maxPlayers: 1,
				state: "hibernated",
			})
		).toBe(WAKER_TEXT.javaMotd);
	});

	test("java legacy ping keeps a one-line MOTD", () => {
		const reply = legacyPingReply({
			disabledReason: "trial_exhausted",
			maxPlayers: 5,
			state: "disabled",
		});
		const text = Buffer.from(reply.subarray(3)).swap16().toString("utf16le");
		expect(text).toContain(`${ASLEEP_MOTD} - ${WAKER_TEXT.trialExhausted}`);
		expect(text).not.toContain("\n");
	});

	test("bedrock: the MOTD carries the reason", () => {
		const info = {
			disabledReason: "trial_exhausted" as const,
			gamePort: 19_132,
			maxPlayers: 10,
			name: "World",
			serverGuid: 42n,
		};
		expect(bedrockMotd(info).split(";")[1]).toBe(WAKER_TEXT.trialExhausted);
		const result = handleRaknetDatagram(buildUnconnectedPing(1n, 2n), info);
		expect(parsePong(result.reply as Uint8Array)?.motd).toContain(
			WAKER_TEXT.trialExhausted
		);
		const { disabledReason: _, ...hibernated } = info;
		expect(bedrockMotd(hibernated).split(";")[1]).toBe(WAKER_TEXT.bedrockMotd);
	});

	test("source: the connect reject carries the reason", () => {
		expect(parseConnectReject(connectRejectReply(7, "billing"))).toEqual({
			challenge: 7,
			reason: WAKER_TEXT.wakeDisabled,
		});
		expect(parseConnectReject(connectRejectReply(7))?.reason).toBe(
			WAKER_TEXT.sourceReject
		);
	});

	test("the reason only applies to disabled assignments", () => {
		const base: WakerAssignment = {
			disabledReason: "trial_exhausted",
			gameId: "minecraft-java",
			ip: "203.0.113.5",
			maxPlayers: 20,
			name: "x",
			ports: [{ port: 25_565, protocol: "tcp" }],
			serverId: "s1",
			state: "disabled",
		};
		expect(disabledReasonOf(base)).toBe("trial_exhausted");
		expect(disabledReasonOf({ ...base, state: "hibernated" })).toBeUndefined();
	});
});

describe("rejected wakes (v4 F10)", () => {
	const assignment: WakerAssignment = {
		gameId: "minecraft-java",
		ip: "203.0.113.6",
		maxPlayers: 20,
		name: "Trial",
		ports: [{ port: 25_565, protocol: "tcp" }],
		serverId: "trial",
		state: "hibernated",
	};

	const wakerWith = (response: WakeResponse) => {
		const requests: WakeRequest[] = [];
		const registry = new AssignmentRegistry();
		registry.replace([assignment]);
		const statuses: string[] = [];
		const waker = new Waker({
			addresses: null,
			control: {
				assignments: () =>
					Promise.resolve({ assignments: [], pollIntervalSeconds: 15 }),
				wake: (request) => {
					requests.push(request);
					return Promise.resolve(response);
				},
			},
			listenPorts: [],
			onWake: (event) => statuses.push(event.status ?? "error"),
			registry,
		});
		return { registry, requests, statuses, waker };
	};

	/** The fake control plane answers with resolved promises: drain microtasks only. */
	const settle = async (statuses: string[]) => {
		for (let i = 0; i < 100 && statuses.length === 0; i += 1) {
			await Promise.resolve();
		}
	};

	test("a rejection with a reason marks the IP disabled until the next poll", async () => {
		const { registry, requests, statuses, waker } = wakerWith({
			reason: "trial_exhausted",
			status: "rejected",
		});
		waker.requestWake(assignment.ip, "minecraft_login");
		await settle(statuses);
		expect(requests).toHaveLength(1);
		expect(registry.byIp(assignment.ip)).toMatchObject({
			disabledReason: "trial_exhausted",
			state: "disabled",
		});
		// Disabled assignments never POST a wake.
		expect(registry.claimWake(assignment.ip, Date.now() + 120_000)).toBe(false);
		// The next poll is authoritative again.
		registry.replace([assignment]);
		expect(registry.byIp(assignment.ip)?.state).toBe("hibernated");
	});

	test("a rejection without a reason keeps the assignment as it is", async () => {
		const { registry, statuses, waker } = wakerWith({ status: "rejected" });
		waker.requestWake(assignment.ip, "minecraft_login");
		await settle(statuses);
		expect(statuses).toEqual(["rejected"]);
		expect(registry.byIp(assignment.ip)?.state).toBe("hibernated");
	});
});
