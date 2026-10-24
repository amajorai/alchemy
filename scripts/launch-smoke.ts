/**
 * Launch smoke test (runbook stage 3, v5): creates ONE REAL server per game
 * through the platform API, checks what players see, hibernates, wakes
 * and destroys it. It costs real money and must only run against an
 * internal account (billing disabled or Polar in sandbox mode). It never
 * runs in CI and refuses to start without `--confirm-real-servers`.
 *
 *   SMOKE_API_URL=https://api.example.com \
 *   SMOKE_API_KEY=agc_… \                  # API key of the internal account
 *   SMOKE_CS2_GSLT=… \                     # optional: CS2 is skipped without it
 *   bun scripts/launch-smoke.ts --confirm-real-servers [--location nbg1]
 *     [--only java-spark,tf2-ember] [--keep] [--no-hibernate] [--no-probe]
 *     [--timeout-minutes 45]
 *
 * Pairs (runbook stage 3): Minecraft Java on Spark, Bedrock on Spark, TF2
 * on Ember, CS2 on Blaze (GSLT), all with the Static IP add-on, plus one
 * Spark Java server without it. Per server:
 *   1. create → active + game running; the game answers a status probe;
 *   2. with the Static IP: enable auto-wake, hibernate, and the waker
 *      answers on the same address as "sleeping" (status pings never wake);
 *      Java additionally wakes by a login attempt (join-to-wake);
 *      without it: hibernate and the connect address is released;
 *   3. wake (API, or the Java join) → active, the game answers again; the
 *      wake time is reported (target: p95 < 90 s with the golden image);
 *   4. delete (unless --keep), always attempted after a failure too.
 * Exits 0 when every pair passed, 1 otherwise, 2 on a usage error.
 */
import { connect } from "bun";

import {
	buildHandshake,
	buildLoginStart,
} from "../apps/waker/src/protocols/minecraft-java";
import type {
	CreateServerResponse,
	GameServerDto,
} from "../packages/shared/src/api";
import {
	CLIENT_CAPABILITIES_HEADER,
	formatClientCapabilities,
} from "../packages/shared/src/api";
import type { GameId } from "../packages/shared/src/games";
import { GAMES } from "../packages/shared/src/games";
import type { LocationId, PlanId } from "../packages/shared/src/plans";
import {
	formatCents,
	LAUNCH_LOCATIONS,
	LocationIdSchema,
	PLANS,
	STATIC_IP_ADDON,
} from "../packages/shared/src/plans";
import { gamePort, type ProbeResult, probeGame } from "./game-probes";

export interface SmokePair {
	gameId: GameId;
	label: string;
	planId: PlanId;
	staticIp: boolean;
}

/** Runbook stage 3 pairs. */
export const SMOKE_PAIRS: readonly SmokePair[] = [
	{
		gameId: "minecraft-java",
		label: "java-spark",
		planId: "spark",
		staticIp: true,
	},
	{
		gameId: "minecraft-bedrock",
		label: "bedrock-spark",
		planId: "spark",
		staticIp: true,
	},
	{ gameId: "tf2", label: "tf2-ember", planId: "ember", staticIp: true },
	{ gameId: "cs2", label: "cs2-blaze", planId: "blaze", staticIp: true },
	{
		gameId: "minecraft-java",
		label: "java-spark-dynamic-ip",
		planId: "spark",
		staticIp: false,
	},
];

export const CONFIRM_FLAG = "--confirm-real-servers";
const API_KEY_PREFIX = "agc_";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const POLL_MS = 10_000;
const PROBE_ATTEMPT_MS = 15_000;
const JAVA_LOGIN_STATE = 2;
const TRAILING_SLASHES = /\/+$/;
const BRACKETED_ADDRESS = /^\[([^\]]+)\](?::(\d+))?$/;
const ERROR_STATUSES = new Set(["error", "deleted", "suspended"]);

export interface SmokeArgs {
	confirmed: boolean;
	hibernate: boolean;
	keep: boolean;
	location: LocationId;
	only: string[] | null;
	probe: boolean;
	timeoutMs: number;
}

const USAGE = `Usage: bun scripts/launch-smoke.ts ${CONFIRM_FLAG} [--location nbg1] [--only <label,…>] [--keep] [--no-hibernate] [--no-probe] [--timeout-minutes 45]`;

export function parseSmokeArgs(argv: string[]): SmokeArgs {
	const args: SmokeArgs = {
		confirmed: false,
		hibernate: true,
		keep: false,
		location: "nbg1",
		only: null,
		probe: true,
		timeoutMs: 45 * 60_000,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const value = argv[i + 1];
		switch (flag) {
			case CONFIRM_FLAG:
				args.confirmed = true;
				break;
			case "--keep":
				args.keep = true;
				break;
			case "--no-hibernate":
				args.hibernate = false;
				break;
			case "--no-probe":
				args.probe = false;
				break;
			case "--location": {
				const location = LocationIdSchema.safeParse(value);
				if (
					!(
						location.success &&
						(LAUNCH_LOCATIONS as readonly string[]).includes(location.data)
					)
				) {
					throw new Error(
						`--location must be a launch location (${LAUNCH_LOCATIONS.join(", ")})\n${USAGE}`
					);
				}
				args.location = location.data;
				i += 1;
				break;
			}
			case "--only": {
				const labels = (value ?? "").split(",").filter(Boolean);
				const unknown = labels.filter(
					(label) => !SMOKE_PAIRS.some((pair) => pair.label === label)
				);
				if (labels.length === 0 || unknown.length > 0) {
					throw new Error(
						`--only takes pair labels (${SMOKE_PAIRS.map((pair) => pair.label).join(", ")})\n${USAGE}`
					);
				}
				args.only = labels;
				i += 1;
				break;
			}
			case "--timeout-minutes": {
				const minutes = Number(value);
				if (!(Number.isFinite(minutes) && minutes > 0)) {
					throw new Error(`--timeout-minutes needs a number\n${USAGE}`);
				}
				args.timeoutMs = minutes * 60_000;
				i += 1;
				break;
			}
			default:
				throw new Error(`Unknown argument "${flag}"\n${USAGE}`);
		}
	}
	return args;
}

export interface SmokeConfig {
	apiKey: string;
	apiUrl: string;
	cs2Gslt: string | undefined;
}

/** Validate the env; refuses plain http except for localhost. */
export function readSmokeConfig(
	env: Record<string, string | undefined>
): SmokeConfig {
	const apiUrl = env.SMOKE_API_URL?.trim().replace(TRAILING_SLASHES, "");
	const apiKey = env.SMOKE_API_KEY?.trim();
	if (!(apiUrl && apiKey)) {
		throw new Error("SMOKE_API_URL and SMOKE_API_KEY are required");
	}
	const url = new URL(apiUrl);
	if (url.protocol !== "https:" && !LOCAL_HOSTS.has(url.hostname)) {
		throw new Error("SMOKE_API_URL must be https:// (http only for localhost)");
	}
	if (!apiKey.startsWith(API_KEY_PREFIX)) {
		throw new Error(`SMOKE_API_KEY must be an API key (${API_KEY_PREFIX}…)`);
	}
	return { apiKey, apiUrl, cs2Gslt: env.SMOKE_CS2_GSLT?.trim() || undefined };
}

/** The pairs to run: `--only`, minus CS2 without a GSLT (LAN-only, B10). */
export function selectPairs(
	args: Pick<SmokeArgs, "only">,
	config: Pick<SmokeConfig, "cs2Gslt">
): { pairs: SmokePair[]; skipped: string[] } {
	const skipped: string[] = [];
	const pairs = SMOKE_PAIRS.filter((pair) => {
		if (args.only && !args.only.includes(pair.label)) {
			return false;
		}
		if (pair.gameId === "cs2" && !config.cs2Gslt) {
			skipped.push(
				`${pair.label}: SMOKE_CS2_GSLT is not set (without a GSLT CS2 is LAN-only)`
			);
			return false;
		}
		return true;
	});
	return { pairs, skipped };
}

/** What the run creates and what it costs per hour, printed before anything happens. */
export function describePlan(
	pairs: readonly SmokePair[],
	location: LocationId
) {
	let hourlyCents = 0;
	const lines = pairs.map((pair) => {
		const plan = PLANS[pair.planId];
		const rate =
			plan.priceHourlyCents +
			(pair.staticIp ? STATIC_IP_ADDON.priceHourlyCents : 0);
		hourlyCents += rate;
		return `  ${pair.label.padEnd(22)} ${GAMES[pair.gameId].name} on ${plan.name} in ${location}${pair.staticIp ? " + Static IP" : ""} (list price ${rate.toFixed(1)}¢/h)`;
	});
	return [
		`Launch smoke test: ${pairs.length} real server(s)`,
		...lines,
		`  list price while running: ~${formatCents(Math.ceil(hourlyCents))}/h; Hetzner bills every started hour per VM`,
	].join("\n");
}

/** `host:port` from a connect address (IPv6 in brackets), else null. */
export function parseAddress(
	address: string | null,
	fallbackPort: number
): { host: string; port: number } | null {
	if (!address) {
		return null;
	}
	const bracketed = BRACKETED_ADDRESS.exec(address);
	if (bracketed?.[1]) {
		return {
			host: bracketed[1],
			port: bracketed[2] ? Number(bracketed[2]) : fallbackPort,
		};
	}
	const lastColon = address.lastIndexOf(":");
	if (lastColon > 0 && address.indexOf(":") === lastColon) {
		const port = Number(address.slice(lastColon + 1));
		if (Number.isInteger(port) && port > 0) {
			return { host: address.slice(0, lastColon), port };
		}
	}
	return { host: address, port: fallbackPort };
}

type FetchFn = (
	input: string,
	init?: { body?: string; headers?: Record<string, string>; method?: string }
) => Promise<Response>;

export class SmokeApi {
	readonly #config: SmokeConfig;
	readonly #fetch: FetchFn;

	constructor(
		config: SmokeConfig,
		fetchFn: FetchFn = fetch as unknown as FetchFn
	) {
		this.#config = config;
		this.#fetch = fetchFn;
	}

	async request<T>(method: string, path: string, body?: unknown): Promise<T> {
		const response = await this.#fetch(`${this.#config.apiUrl}${path}`, {
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${this.#config.apiKey}`,
				[CLIENT_CAPABILITIES_HEADER]: formatClientCapabilities(),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			method,
		});
		const text = await response.text();
		if (!response.ok) {
			throw new Error(
				`${method} ${path}: ${response.status} ${text.slice(0, 300)}`
			);
		}
		return (text ? JSON.parse(text) : null) as T;
	}

	getServer(id: string): Promise<GameServerDto> {
		return this.request("GET", `/api/servers/${id}`);
	}
}

const sleep = (ms: number) =>
	new Promise<void>((resolveSleep) => {
		setTimeout(resolveSleep, ms);
	});

export interface SmokeContext {
	api: SmokeApi;
	args: SmokeArgs;
	config: SmokeConfig;
	log: (line: string) => void;
	/** Poll interval (tests). */
	pollMs?: number;
	probe?: (pair: SmokePair, server: GameServerDto) => Promise<ProbeResult>;
}

/** Poll the server until `done`, failing on an error status or the deadline. */
async function waitForServer(
	ctx: SmokeContext,
	id: string,
	what: string,
	done: (server: GameServerDto) => boolean,
	deadline: number
): Promise<GameServerDto> {
	for (;;) {
		// biome-ignore lint/performance/noAwaitInLoops: polling one server
		const server = await ctx.api.getServer(id);
		if (done(server)) {
			return server;
		}
		if (ERROR_STATUSES.has(server.status)) {
			throw new Error(
				`${what}: server is ${server.status} (${server.statusMessage ?? "no message"})`
			);
		}
		if (Date.now() > deadline) {
			throw new Error(`${what}: timed out in status ${server.status}`);
		}
		await sleep(ctx.pollMs ?? POLL_MS);
	}
}

const defaultProbe = (pair: SmokePair, server: GameServerDto) => {
	const game = GAMES[pair.gameId];
	const target = parseAddress(
		server.connectAddress ?? server.ipv4,
		gamePort(game)
	);
	if (!target) {
		throw new Error("server has no connect address");
	}
	return probeGame(game, target);
};

/** Probe until `accept` holds or the deadline passes. */
async function probeUntil(
	ctx: SmokeContext,
	pair: SmokePair,
	server: GameServerDto,
	accept: (result: ProbeResult) => boolean,
	deadline: number
): Promise<ProbeResult> {
	const probe = ctx.probe ?? defaultProbe;
	let last = "no answer";
	for (;;) {
		try {
			// biome-ignore lint/performance/noAwaitInLoops: one probe at a time
			const result = await probe(pair, server);
			if (accept(result)) {
				return result;
			}
			last = `answered "${result.name}" (sleeping: ${result.sleeping})`;
		} catch (error) {
			last = error instanceof Error ? error.message : String(error);
		}
		if (Date.now() > deadline) {
			throw new Error(`probe ${pair.label}: ${last}`);
		}
		await sleep(Math.min(ctx.pollMs ?? PROBE_ATTEMPT_MS, PROBE_ATTEMPT_MS));
	}
}

/** Minecraft Java join attempt (login start) so the waker queues a wake. */
export function javaJoinAttempt(target: { host: string; port: number }) {
	return new Promise<void>((resolveJoin, rejectJoin) => {
		connect({
			hostname: target.host,
			port: target.port,
			socket: {
				close() {
					resolveJoin();
				},
				connectError(_socket, error) {
					rejectJoin(error);
				},
				data(socket) {
					// The waker answers with a Disconnect ("waking up") and closes.
					socket.end();
				},
				error(_socket, error) {
					rejectJoin(error);
				},
				open(socket) {
					const handshake = buildHandshake(
						target.host,
						target.port,
						JAVA_LOGIN_STATE
					);
					const login = buildLoginStart("alchemy-smoke");
					const packet = new Uint8Array(handshake.length + login.length);
					packet.set(handshake);
					packet.set(login, handshake.length);
					socket.write(packet);
				},
			},
		}).catch(rejectJoin);
	});
}

export interface PairResult {
	error: string | null;
	label: string;
	/** Step name -> seconds. */
	timings: Record<string, number>;
}

const isRunning = (server: GameServerDto) =>
	server.status === "active" && server.powerState === "running";

const seconds = (since: number) => Math.round((Date.now() - since) / 1000);

async function createServer(ctx: SmokeContext, pair: SmokePair) {
	const game = GAMES[pair.gameId];
	const created = await ctx.api.request<CreateServerResponse>(
		"POST",
		"/api/servers",
		{
			...(game.eula ? { acceptEula: true } : {}),
			gameId: pair.gameId,
			location: ctx.args.location,
			name: `smoke-${pair.label}`.slice(0, 48),
			planId: pair.planId,
			staticIp: pair.staticIp,
			variables:
				pair.gameId === "cs2" && ctx.config.cs2Gslt
					? { SRCDS_TOKEN: ctx.config.cs2Gslt }
					: {},
		}
	);
	if (created.checkoutUrl) {
		ctx.log(
			`[${pair.label}] billing is on: complete the sandbox checkout at ${created.checkoutUrl}`
		);
	}
	return created.server;
}

/** Hibernate (and with the Static IP check the waker), then wake. */
async function hibernateAndWake(
	ctx: SmokeContext,
	pair: SmokePair,
	server: GameServerDto,
	timings: Record<string, number>,
	deadline: number
) {
	if (pair.staticIp) {
		await ctx.api.request("PATCH", `/api/servers/${server.id}`, {
			autoWake: { enabled: true },
		});
	}
	let started = Date.now();
	await ctx.api.request("POST", `/api/servers/${server.id}/hibernate`);
	const hibernated = await waitForServer(
		ctx,
		server.id,
		"hibernate",
		(next) => next.status === "hibernated",
		deadline
	);
	timings.hibernate = seconds(started);
	if (pair.staticIp && ctx.args.probe) {
		const sleeping = await probeUntil(
			ctx,
			pair,
			server,
			(result) => result.sleeping,
			deadline
		);
		ctx.log(`[${pair.label}] waker answers: "${sleeping.name}"`);
	} else if (!pair.staticIp && hibernated.connectAddress) {
		ctx.log(
			`[${pair.label}] note: hibernated without a Static IP still reports ${hibernated.connectAddress}`
		);
	}
	started = Date.now();
	const target = parseAddress(
		server.connectAddress,
		gamePort(GAMES[pair.gameId])
	);
	if (
		pair.staticIp &&
		pair.gameId === "minecraft-java" &&
		target &&
		ctx.args.probe
	) {
		await javaJoinAttempt(target);
		ctx.log(`[${pair.label}] join attempt sent to the waker`);
	} else {
		await ctx.api.request("POST", `/api/servers/${server.id}/wake`);
	}
	const woken = await waitForServer(
		ctx,
		server.id,
		"wake",
		isRunning,
		deadline
	);
	if (ctx.args.probe) {
		await probeUntil(ctx, pair, woken, (result) => !result.sleeping, deadline);
	}
	timings.wake = seconds(started);
}

/** One pair, end to end. Never throws: the error is in the result. */
export async function runPair(
	ctx: SmokeContext,
	pair: SmokePair
): Promise<PairResult> {
	const timings: Record<string, number> = {};
	const deadline = Date.now() + ctx.args.timeoutMs;
	let serverId: string | null = null;
	let error: string | null = null;
	try {
		let started = Date.now();
		const created = await createServer(ctx, pair);
		serverId = created.id;
		ctx.log(`[${pair.label}] created ${created.id} (${created.slug})`);
		let server = await waitForServer(
			ctx,
			created.id,
			"create",
			isRunning,
			deadline
		);
		timings.create = seconds(started);
		if (ctx.args.probe) {
			started = Date.now();
			const result = await probeUntil(
				ctx,
				pair,
				server,
				(probe) => !probe.sleeping,
				deadline
			);
			timings.firstProbe = seconds(started);
			ctx.log(
				`[${pair.label}] game answers at ${server.connectAddress}: "${result.name}"`
			);
		}
		if (ctx.args.hibernate) {
			await hibernateAndWake(ctx, pair, server, timings, deadline);
			server = await ctx.api.getServer(created.id);
		}
	} catch (caught) {
		error = caught instanceof Error ? caught.message : String(caught);
		ctx.log(`[${pair.label}] FAILED: ${error}`);
	} finally {
		if (serverId && !ctx.args.keep) {
			try {
				await ctx.api.request("DELETE", `/api/servers/${serverId}`);
				ctx.log(`[${pair.label}] delete requested`);
			} catch (caught) {
				const message =
					caught instanceof Error ? caught.message : String(caught);
				ctx.log(
					`[${pair.label}] DELETE FAILED, remove ${serverId} by hand: ${message}`
				);
				error ??= `delete failed: ${message}`;
			}
		}
	}
	return { error, label: pair.label, timings };
}

/** Summary table. */
export function formatResults(results: readonly PairResult[]): string {
	return [
		"Results:",
		...results.map((result) => {
			const timings = Object.entries(result.timings)
				.map(([step, value]) => `${step} ${value}s`)
				.join(", ");
			return `  ${result.error ? "FAIL" : "ok  "} ${result.label.padEnd(22)} ${timings}${result.error ? ` — ${result.error}` : ""}`;
		}),
	].join("\n");
}

export async function runSmoke(options: {
	argv: string[];
	env: Record<string, string | undefined>;
	fetch?: FetchFn;
	log?: (line: string) => void;
	pollMs?: number;
	probe?: SmokeContext["probe"];
}): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const args = parseSmokeArgs(options.argv);
	const config = readSmokeConfig(options.env);
	const { pairs, skipped } = selectPairs(args, config);
	log(describePlan(pairs, args.location));
	for (const reason of skipped) {
		log(`  skipped ${reason}`);
	}
	if (!args.confirmed) {
		log(`\nRefusing to create real servers without ${CONFIRM_FLAG}.`);
		return 2;
	}
	if (pairs.length === 0) {
		log("Nothing to run.");
		return 2;
	}
	const ctx: SmokeContext = {
		api: new SmokeApi(config, options.fetch),
		args,
		config,
		log,
		pollMs: options.pollMs,
		probe: options.probe,
	};
	const results = await Promise.all(pairs.map((pair) => runPair(ctx, pair)));
	log(formatResults(results));
	return results.every((result) => result.error === null) ? 0 : 1;
}

if (import.meta.main) {
	try {
		process.exit(
			await runSmoke({ argv: process.argv.slice(2), env: process.env })
		);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
}
