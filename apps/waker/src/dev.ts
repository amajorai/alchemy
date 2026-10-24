/**
 * Local development runner (`bun run dev` in apps/waker). Never touches the
 * network interface.
 *
 *   WAKER_DEV_ASSIGNMENTS='[{"ip":"127.0.0.2","serverId":"dev","gameId":"minecraft-java",
 *     "name":"Dev","maxPlayers":20,"state":"hibernated","ports":[{"port":25565,"protocol":"tcp"}]}]'
 *       Serve these assignments; wakes are only logged (the assignment turns "waking").
 *   (unset) Poll a real control plane: WAKER_CONTROL_PLANE_URL, WAKER_TOKEN,
 *       WAKER_LOCATION (+ WAKER_SERVER_ID to impersonate a waker VM).
 *   WAKER_DEV_PORT_OFFSET=<n>  Bind every port + n (e.g. 10000 when a real game runs locally).
 *
 * Assignment IPs must be loopback addresses (127.0.0.0/8 is all local on
 * Linux; on macOS add aliases with `sudo ifconfig lo0 alias 127.0.0.2`).
 */
import type {
	WakeRequest,
	WakeResponse,
	WakerAssignment,
	WakerAssignmentsResponse,
} from "@alchemy/shared/waker";
import {
	WAKER_POLL_INTERVAL_SECONDS,
	WakerAssignmentSchema,
} from "@alchemy/shared/waker";
import { z } from "zod";

import type { ControlApi } from "./control";
import { ControlClient } from "./control";
import { createLogger, setLogLevel } from "./log";
import { loadWakerConfigFromEnv } from "./main";
import { Waker } from "./waker";

const log = createLogger("dev");
const LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** In-memory control plane for local development and tests. */
export class FakeControl implements ControlApi {
	readonly wakes: WakeRequest[] = [];
	private readonly items: Map<string, WakerAssignment>;
	private readonly pollIntervalSeconds: number;
	wakeStatus: WakeResponse["status"] = "queued";

	constructor(
		assignments: readonly WakerAssignment[],
		pollIntervalSeconds = WAKER_POLL_INTERVAL_SECONDS
	) {
		this.items = new Map(assignments.map((a) => [a.ip, a]));
		this.pollIntervalSeconds = pollIntervalSeconds;
	}

	set(assignments: readonly WakerAssignment[]): void {
		this.items.clear();
		for (const assignment of assignments) {
			this.items.set(assignment.ip, assignment);
		}
	}

	assignments(): Promise<WakerAssignmentsResponse> {
		return Promise.resolve({
			assignments: [...this.items.values()],
			pollIntervalSeconds: this.pollIntervalSeconds,
		});
	}

	wake(request: WakeRequest): Promise<WakeResponse> {
		this.wakes.push(request);
		const assignment = this.items.get(request.ip);
		if (!assignment) {
			return Promise.resolve({ status: "rejected" });
		}
		if (this.wakeStatus === "queued") {
			this.items.set(request.ip, { ...assignment, state: "waking" });
		}
		return Promise.resolve(
			this.wakeStatus === "rate_limited"
				? { retryAfterSeconds: 10, status: "rate_limited" }
				: { status: this.wakeStatus }
		);
	}
}

const parseDevAssignments = (raw: string): WakerAssignment[] => {
	const parsed = z.array(WakerAssignmentSchema).parse(JSON.parse(raw));
	for (const assignment of parsed) {
		if (!LOOPBACK.test(assignment.ip)) {
			throw new Error(
				`WAKER_DEV_ASSIGNMENTS: ${assignment.ip} is not a loopback address`
			);
		}
	}
	return parsed;
};

async function main(): Promise<void> {
	setLogLevel("debug");
	const offset = Number(process.env.WAKER_DEV_PORT_OFFSET ?? "0");
	if (!Number.isInteger(offset) || offset < 0 || offset > 60_000) {
		throw new Error("WAKER_DEV_PORT_OFFSET must be an integer in [0, 60000]");
	}
	let control: ControlApi;
	const raw = process.env.WAKER_DEV_ASSIGNMENTS;
	if (raw) {
		control = new FakeControl(parseDevAssignments(raw), 5);
		const original = control.wake.bind(control);
		control.wake = async (request) => {
			log.info("wake requested", request);
			return await original(request);
		};
	} else {
		const config = loadWakerConfigFromEnv();
		control = new ControlClient({
			baseUrl: config.controlPlaneUrl,
			location: config.location,
			serverId: () => config.hetznerServerId,
			token: config.token,
		});
	}
	const waker = new Waker({
		addresses: null,
		bindPort: (port) => port.port + offset,
		control,
	});
	await waker.start();
	log.info("dev waker running", {
		assignments: waker.registry.list().map((a) => `${a.ip} ${a.gameId}`),
		portOffset: offset,
	});
	process.once("SIGINT", () => {
		waker.stop().finally(() => process.exit(0));
	});
}

if (import.meta.main) {
	await main();
}
