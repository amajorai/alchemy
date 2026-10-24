/**
 * Simulated Minecraft-like game server for the agent's "process" runtime
 * (local development and tests). Run with cwd = game data directory.
 *
 * - Prints boot logs over ~2s ending with `Done (1.234s)! For help, type "help"`.
 * - stdin commands: help, say <msg>, save-all, save-off, save-on, stop
 *   (graceful shutdown, exit 0), plus the player commands of the flavor
 *   (see fake-players.ts: list, kick, ban, op, whitelist, status, kickid,
 *   banid, …) and the debug commands `join <name>` / `leave <name>`;
 *   anything else -> Unknown command.
 * - Creates server.properties / ops.json / world/level.dat on first run;
 *   motd / max-players in server.properties follow the env on every boot.
 * - Answers the Minecraft Server List Ping on FAKE_GAME_PORT (default 25565),
 *   with the simulated players as online count and sample.
 * - Exits 0 on SIGTERM after shutdown logs.
 *
 * Env: FAKE_GAME_PORT, FAKE_GAME_MAX_PLAYERS (20), FAKE_GAME_BOOT_MS (2000),
 * FAKE_GAME_MOTD, FAKE_GAME_FLAVOR (java | bedrock | tf2 | cs2; inferred
 * from the game's variables when unset).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { detectFlavor, type FakeLine, FakeRoster } from "./fake-players";

const WHITESPACE = /\s+/;
const MOTD_LINE = /^motd=.*$/m;
const NAMESPACE_PREFIX = /^minecraft:/;
const MAX_PLAYERS_LINE = /^max-players=.*$/m;

const port = Number(
	process.env.FAKE_GAME_PORT ?? process.env.SERVER_PORT ?? "25565"
);
const maxPlayers = Number(process.env.FAKE_GAME_MAX_PLAYERS ?? "20");
const bootMs = Number(process.env.FAKE_GAME_BOOT_MS ?? "2000");
const motd = process.env.FAKE_GAME_MOTD ?? "An Alchemy Game Cloud server";

const roster = new FakeRoster({
	dir: process.cwd(),
	flavor: detectFlavor(process.env),
	maxPlayers,
	serverName: motd,
});
let running = false;
let stopping = false;
let saving = true;

function timestamp(): string {
	const d = new Date();
	return [d.getHours(), d.getMinutes(), d.getSeconds()]
		.map((n) => String(n).padStart(2, "0"))
		.join(":");
}

function log(message: string, level = "INFO", thread = "Server thread"): void {
	process.stdout.write(`[${timestamp()}] [${thread}/${level}]: ${message}\n`);
}

function bedrockTimestamp(): string {
	const d = new Date();
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}:${pad(d.getMilliseconds(), 3)}`;
}

/** Print roster output in the flavor's console dialect. */
function print(lines: FakeLine[]): void {
	for (const entry of lines) {
		if (entry.plain) {
			process.stdout.write(`${entry.text}\n`);
		} else if (roster.flavor === "bedrock") {
			process.stdout.write(`[${bedrockTimestamp()} INFO] ${entry.text}\n`);
		} else {
			log(entry.text);
		}
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureFiles(): void {
	if (existsSync("server.properties")) {
		// Like the itzg image, startup variables override server.properties on every boot.
		const props = readFileSync("server.properties", "utf8")
			.replace(MOTD_LINE, `motd=${motd}`)
			.replace(MAX_PLAYERS_LINE, `max-players=${maxPlayers}`);
		writeFileSync("server.properties", props);
	} else {
		writeFileSync(
			"server.properties",
			[
				"#Minecraft server properties",
				`#${new Date().toUTCString()}`,
				"difficulty=easy",
				"gamemode=survival",
				`max-players=${maxPlayers}`,
				`motd=${motd}`,
				"online-mode=true",
				"pvp=true",
				`server-port=${port}`,
				"view-distance=10",
				"",
			].join("\n")
		);
	}
	roster.load();
	if (!existsSync("eula.txt")) {
		writeFileSync("eula.txt", "eula=true\n");
	}
	if (!existsSync("world/level.dat")) {
		mkdirSync("world/region", { recursive: true });
		// gzip'd NBT-ish blob: binary so the file manager marks it non-editable.
		const nbt = new Uint8Array(64);
		nbt.set([0x0a, 0x00, 0x00, 0x0a, 0x00, 0x04, 0x44, 0x61, 0x74, 0x61]);
		writeFileSync("world/level.dat", Bun.gzipSync(nbt));
		writeFileSync("world/region/r.0.0.mca", new Uint8Array(4096));
	}
}

// --- Server List Ping -------------------------------------------------------

function varInt(value: number): number[] {
	const out: number[] = [];
	let v = value >>> 0;
	do {
		let byte = v & 0x7f;
		v >>>= 7;
		if (v !== 0) {
			byte |= 0x80;
		}
		out.push(byte);
	} while (v !== 0);
	return out;
}

function readVarInt(buf: Uint8Array, offset: number): [number, number] | null {
	let value = 0;
	for (let i = 0; i < 5; i += 1) {
		const byte = buf[offset + i];
		if (byte === undefined) {
			return null;
		}
		value |= (byte & 0x7f) << (7 * i);
		if ((byte & 0x80) === 0) {
			return [value, i + 1];
		}
	}
	return null;
}

function statusPacket(): Uint8Array {
	const json = JSON.stringify({
		description: { text: motd },
		players: {
			max: maxPlayers,
			online: roster.online.length,
			sample: roster.online.slice(0, 12).map((p) => ({
				id: p.uuid,
				name: p.name,
			})),
		},
		version: { name: "1.21.4", protocol: 769 },
	});
	const str = new TextEncoder().encode(json);
	const body = [...varInt(0), ...varInt(str.length), ...str];
	return Uint8Array.from([...varInt(body.length), ...body]);
}

/** Process complete packets in `buf`; returns the unconsumed remainder. */
function handlePackets(
	buf: Uint8Array,
	reply: (data: Uint8Array) => void,
	state: { stage: number }
): Uint8Array {
	let offset = 0;
	while (offset < buf.length) {
		const len = readVarInt(buf, offset);
		if (!len || offset + len[1] + len[0] > buf.length) {
			break;
		}
		const start = offset + len[1];
		const id = readVarInt(buf, start);
		const packet = buf.subarray(start, start + len[0]);
		offset = start + len[0];
		if (!id) {
			continue;
		}
		if (state.stage === 0 && id[0] === 0) {
			state.stage = 1; // handshake
		} else if (state.stage === 1 && id[0] === 0) {
			reply(statusPacket());
		} else if (state.stage === 1 && id[0] === 1) {
			reply(Uint8Array.from([...varInt(packet.length), ...packet])); // ping/pong echo
		}
	}
	return buf.subarray(offset);
}

function startPingServer(): void {
	try {
		Bun.listen<{ buf: Uint8Array; state: { stage: number } }>({
			hostname: "0.0.0.0",
			port,
			socket: {
				data(socket, data) {
					const merged = new Uint8Array(socket.data.buf.length + data.length);
					merged.set(socket.data.buf);
					merged.set(data, socket.data.buf.length);
					socket.data.buf = handlePackets(
						merged,
						(out) => socket.write(out),
						socket.data.state
					);
				},
				open(socket) {
					socket.data = { buf: new Uint8Array(), state: { stage: 0 } };
				},
			},
		});
	} catch (error) {
		log(`**** FAILED TO BIND TO PORT! (${String(error)})`, "WARN");
	}
}

// --- Lifecycle ----------------------------------------------------------------

async function boot(): Promise<void> {
	const started = performance.now();
	const step = bootMs / 10;
	log("Starting minecraft server version 1.21.4");
	ensureFiles();
	await sleep(step);
	log("Loading properties");
	log("Default game type: SURVIVAL");
	await sleep(step);
	log("Generating keypair");
	log(`Starting Minecraft server on *:${port}`);
	startPingServer();
	await sleep(step);
	log("Using epoll channel type");
	log('Preparing level "world"');
	for (const pct of [0, 18, 47, 83, 100]) {
		await sleep(step);
		log(`Preparing spawn area: ${pct}%`, "INFO", "Worker-Main-1");
	}
	await sleep(step);
	log("Time elapsed: 1234 ms");
	const elapsed = ((performance.now() - started) / 1000).toFixed(3);
	running = true;
	log(
		`Done (${elapsed === "0.000" ? "1.234" : elapsed}s)! For help, type "help"`
	);
}

async function shutdown(code = 0): Promise<never> {
	if (stopping) {
		return process.exit(code);
	}
	stopping = true;
	log("Stopping the server");
	log("Stopping server");
	log("Saving players");
	log("Saving worlds");
	await sleep(150);
	log("Saving chunks for level 'ServerLevel[world]'/minecraft:overworld");
	log("ThreadedAnvilChunkStorage (world): All chunks are saved");
	await sleep(100);
	log("ThreadedAnvilChunkStorage: All dimensions are saved");
	process.exit(code);
}

function handleCommand(raw: string): void {
	const line = raw.trim();
	if (!line) {
		return;
	}
	const players = roster.handle(line);
	if (players) {
		print(players);
		return;
	}
	const [command = "", ...rest] = line.split(WHITESPACE);
	const arg = rest.join(" ");
	switch (command.toLowerCase().replace(NAMESPACE_PREFIX, "")) {
		case "help":
			log(
				"/help, /list, /say <message>, /op <player>, /kick, /ban, /pardon, /whitelist, /save-all, /stop, join <name>, leave <name>"
			);
			return;
		case "say":
			log(`[Server] ${arg}`);
			return;
		case "save-all":
			log("Saving the game (this may take a moment!)");
			log("Saved the game");
			return;
		case "save-off":
			saving = false;
			log("Automatic saving is now disabled");
			return;
		case "save-on":
			saving = true;
			log("Automatic saving is now enabled");
			return;
		case "stop":
			shutdown(0);
			return;
		default:
			log(`Unknown or incomplete command, see below for error: ${line}`);
			log("Unknown command");
	}
}

async function readStdin(): Promise<void> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of Bun.stdin.stream()) {
		buffer += decoder.decode(chunk, { stream: true });
		let index = buffer.indexOf("\n");
		while (index !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (running && !stopping) {
				handleCommand(line);
			}
			index = buffer.indexOf("\n");
		}
	}
}

process.on("SIGTERM", () => {
	shutdown(0);
});
process.on("SIGINT", () => {
	shutdown(0);
});

setInterval(() => {
	if (running && !stopping) {
		log(
			saving
				? "Autosaving: saved 0 chunks (world)"
				: "Can't keep up! Is the server overloaded? Running 2011ms or 40 ticks behind",
			saving ? "INFO" : "WARN"
		);
	}
}, 15_000);

await boot();
readStdin().catch(() => undefined);
