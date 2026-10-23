/**
 * Simulated players and player-management commands for the fake game
 * (`fake-game.ts`), so local end-to-end runs exercise the Players tab and
 * the agent's console parsers. The flavor decides the console dialect:
 *
 * - `java`: vanilla `list` / `list uuids`, kick/ban/pardon/op/deop,
 *   `whitelist add|remove|list|on|off`; ops.json, whitelist.json,
 *   banned-players.json and banned-ips.json in the data dir.
 * - `bedrock`: two-line `list`, `kick|op|deop "<name>"`,
 *   `allowlist add|remove "<name>"`; allowlist.json and permissions.json.
 * - `tf2` / `cs2`: `status` in the game's format, `kick "<name>"`,
 *   `kickid`, `banid`, `removeid`, `writeid`, `listid`;
 *   tf/cfg/banned_user.cfg or game/csgo/cfg/banned_user.cfg.
 *
 * `join <name>` / `leave <name>` are debug commands (every flavor) that
 * add or remove a simulated player.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type FakeFlavor = "java" | "bedrock" | "tf2" | "cs2";

export interface FakeLine {
	/** Printed without the log prefix (srcds output, Bedrock name lines). */
	plain?: boolean;
	text: string;
}

export interface FakePlayer {
	joinedAt: number;
	name: string;
	ping: number;
	score: number;
	steamId: string;
	userId: number;
	uuid: string;
	xuid: string;
}

interface JavaBan {
	created: string;
	expires: string;
	name: string;
	reason: string;
	source: string;
	uuid: string;
}

const FLAVORS = new Set<FakeFlavor>(["java", "bedrock", "tf2", "cs2"]);
const QUOTED_TOKEN = /"([^"]*)"|(\S+)/g;
const STEAM_ID = /^(STEAM_[0-5]:[01]:\d+|\[U:1:\d+\])$/;
const FIRST_USER_ID = 2;
const NAMESPACE_PREFIX = /^minecraft:/;

/** FAKE_GAME_FLAVOR, else inferred from the game's startup variables. */
export function detectFlavor(
	env: Record<string, string | undefined>
): FakeFlavor {
	const explicit = env.FAKE_GAME_FLAVOR?.toLowerCase();
	if (explicit && FLAVORS.has(explicit as FakeFlavor)) {
		return explicit as FakeFlavor;
	}
	const keys = Object.keys(env);
	if (keys.some((key) => key.startsWith("CS2_"))) {
		return "cs2";
	}
	if (keys.some((key) => key.startsWith("SRCDS_"))) {
		return "tf2";
	}
	// Bedrock's variables (SERVER_NAME, GAMEMODE) vs Java's (TYPE, MOTD).
	if (env.SERVER_NAME !== undefined && env.TYPE === undefined) {
		return "bedrock";
	}
	return "java";
}

/** Split a command line into tokens, honoring double quotes. */
export function tokenize(line: string): string[] {
	const tokens: string[] = [];
	for (const match of line.matchAll(QUOTED_TOKEN)) {
		tokens.push(match[1] ?? match[2] ?? "");
	}
	return tokens;
}

/** Offline-mode UUID (v3 of "OfflinePlayer:<name>"), like a cracked server. */
export function offlineUuid(name: string): string {
	const hash = createHash("md5").update(`OfflinePlayer:${name}`).digest();
	hash[6] = ((hash[6] ?? 0) % 16) + 0x30;
	hash[8] = ((hash[8] ?? 0) % 64) + 0x80;
	const hex = hash.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function accountId(name: string): number {
	return createHash("sha1").update(name).digest().readUInt32LE(0) % 1e9;
}

function clock(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function logged(text: string): FakeLine {
	return { text };
}

function plain(text: string): FakeLine {
	return { plain: true, text };
}

function readJsonArray<T>(path: string): T[] {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}

export interface FakeRosterOptions {
	dir: string;
	flavor: FakeFlavor;
	maxPlayers: number;
	now?: () => number;
	serverName?: string;
}

/** The simulated player list and its persisted lists. */
export class FakeRoster {
	readonly flavor: FakeFlavor;
	private readonly dir: string;
	private readonly maxPlayers: number;
	private readonly now: () => number;
	private readonly serverName: string;
	private readonly players = new Map<string, FakePlayer>();
	private readonly ops = new Map<string, string>();
	private readonly whitelist = new Map<string, string>();
	private readonly bans = new Map<string, JavaBan>();
	private readonly steamBans = new Set<string>();
	private whitelistEnabled = false;
	private nextUserId = FIRST_USER_ID;

	constructor(options: FakeRosterOptions) {
		this.dir = options.dir;
		this.flavor = options.flavor;
		this.maxPlayers = options.maxPlayers;
		this.now = options.now ?? Date.now;
		this.serverName = options.serverName ?? "Alchemy Game Cloud server";
	}

	get online(): FakePlayer[] {
		return [...this.players.values()];
	}

	private path(rel: string): string {
		return join(this.dir, rel);
	}

	private get bannedUserCfg(): string {
		return this.flavor === "cs2"
			? "game/csgo/cfg/banned_user.cfg"
			: "tf/cfg/banned_user.cfg";
	}

	private writeJson(rel: string, value: unknown): void {
		writeFileSync(this.path(rel), `${JSON.stringify(value, null, 2)}\n`);
	}

	/** Load persisted lists, creating the files a fresh server would. */
	load(): void {
		if (this.flavor === "java") {
			this.loadJava();
		} else if (this.flavor === "bedrock") {
			this.loadBedrock();
		} else {
			this.loadSource();
		}
	}

	private loadNames(rel: string, into: Map<string, string>): void {
		for (const entry of readJsonArray<{ name?: string; uuid?: string }>(
			this.path(rel)
		)) {
			if (entry.name) {
				into.set(entry.name, entry.uuid ?? offlineUuid(entry.name));
			}
		}
	}

	private loadJava(): void {
		this.loadNames("ops.json", this.ops);
		this.loadNames("whitelist.json", this.whitelist);
		for (const entry of readJsonArray<JavaBan>(
			this.path("banned-players.json")
		)) {
			if (entry.name) {
				this.bans.set(entry.name, entry);
			}
		}
		this.saveJava();
		if (!existsSync(this.path("banned-ips.json"))) {
			this.writeJson("banned-ips.json", []);
		}
	}

	private loadBedrock(): void {
		for (const entry of readJsonArray<{ name?: string; xuid?: string }>(
			this.path("allowlist.json")
		)) {
			if (entry.name) {
				this.whitelist.set(entry.name, entry.xuid ?? "");
			}
		}
		this.saveBedrock();
	}

	private loadSource(): void {
		let text = "";
		try {
			text = readFileSync(this.path(this.bannedUserCfg), "utf8");
		} catch {
			// No bans written yet.
		}
		for (const row of text.split("\n").map((l) => tokenize(l))) {
			if (row[0] === "banid" && row[2]) {
				this.steamBans.add(row[2]);
			}
		}
	}

	private saveJava(): void {
		this.writeJson(
			"ops.json",
			[...this.ops].map(([name, uuid]) => ({
				bypassesPlayerLimit: false,
				level: 4,
				name,
				uuid,
			}))
		);
		this.writeJson(
			"whitelist.json",
			[...this.whitelist].map(([name, uuid]) => ({ name, uuid }))
		);
		this.writeJson("banned-players.json", [...this.bans.values()]);
	}

	private saveBedrock(): void {
		this.writeJson(
			"allowlist.json",
			[...this.whitelist].map(([name, xuid]) => ({
				ignoresPlayerLimit: false,
				name,
				xuid,
			}))
		);
		this.writeJson(
			"permissions.json",
			[...this.ops].map(([, xuid]) => ({ permission: "operator", xuid }))
		);
	}

	private writeSteamBans(): void {
		const file = this.path(this.bannedUserCfg);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			[...this.steamBans].map((id) => `banid 0 ${id}\n`).join("")
		);
	}

	private findPlayer(target: string): FakePlayer | undefined {
		const byName = this.players.get(target);
		if (byName) {
			return byName;
		}
		return this.online.find(
			(p) => String(p.userId) === target || p.steamId === target
		);
	}

	/**
	 * Handle a roster command. Returns the console output, or null when the
	 * command is not a player command for this flavor.
	 */
	handle(raw: string): FakeLine[] | null {
		const [command = "", ...args] = tokenize(raw.trim());
		const name = command.toLowerCase().replace(NAMESPACE_PREFIX, "");
		if (name === "join") {
			return this.join(args.join(" "));
		}
		if (name === "leave") {
			return this.leave(args.join(" "));
		}
		switch (this.flavor) {
			case "java":
				return this.java(name, args);
			case "bedrock":
				return this.bedrock(name, args);
			default:
				return this.source(name, args);
		}
	}

	private join(playerName: string): FakeLine[] {
		if (!playerName) {
			return [logged("Usage: join <name>")];
		}
		if (this.players.has(playerName)) {
			return [logged(`${playerName} is already online`)];
		}
		if (this.players.size >= this.maxPlayers) {
			return [logged(`${playerName} was rejected: the server is full`)];
		}
		const id = accountId(playerName);
		const steamId = `[U:1:${id}]`;
		if (this.bans.has(playerName) || this.steamBans.has(steamId)) {
			return [logged(`${playerName} was rejected: banned`)];
		}
		if (this.whitelistEnabled && !this.whitelist.has(playerName)) {
			return [logged(`${playerName} was rejected: not whitelisted`)];
		}
		const player: FakePlayer = {
			joinedAt: this.now(),
			name: playerName,
			ping: 20 + (id % 80),
			score: 0,
			steamId,
			userId: this.nextUserId,
			uuid: offlineUuid(playerName),
			xuid: String(2_535_400_000_000_000 + id),
		};
		this.nextUserId += 1;
		this.players.set(playerName, player);
		if (this.flavor === "java") {
			return [
				logged(
					`${playerName}[/127.0.0.1:50000] logged in with entity id ${player.userId} at (0.5, 64.0, 0.5)`
				),
				logged(`${playerName} joined the game`),
			];
		}
		if (this.flavor === "bedrock") {
			return [logged(`Player connected: ${playerName}, xuid: ${player.xuid}`)];
		}
		return [plain(`Client "${playerName}" connected (127.0.0.1:27005).`)];
	}

	private leave(playerName: string, reason?: string): FakeLine[] {
		const player = this.findPlayer(playerName);
		if (!player) {
			return [logged(`${playerName} is not online`)];
		}
		this.players.delete(player.name);
		if (this.flavor === "java") {
			return [
				logged(`${player.name} lost connection: ${reason ?? "Disconnected"}`),
				logged(`${player.name} left the game`),
			];
		}
		if (this.flavor === "bedrock") {
			return [
				logged(`Player disconnected: ${player.name}, xuid: ${player.xuid}`),
			];
		}
		return [
			plain(
				`Dropped ${player.name} from server (${reason ?? "Disconnect by user."})`
			),
		];
	}

	// --- Java -----------------------------------------------------------------

	private java(command: string, args: string[]): FakeLine[] | null {
		const [target = ""] = args;
		const reason = args.slice(1).join(" ");
		switch (command) {
			case "list": {
				const withUuids = args[0] === "uuids";
				const names = this.online
					.map((p) => (withUuids ? `${p.name} (${p.uuid})` : p.name))
					.join(", ");
				return [
					logged(
						`There are ${this.players.size} of a max of ${this.maxPlayers} players online: ${names}`
					),
				];
			}
			case "kick":
				if (!this.players.has(target)) {
					return [logged("No player was found")];
				}
				this.leave(target, reason || "Kicked by an operator");
				return [
					logged(`Kicked ${target}: ${reason || "Kicked by an operator"}`),
				];
			case "ban": {
				if (!target) {
					return [logged("Usage: /ban <targets> [<reason>]")];
				}
				if (this.bans.has(target)) {
					return [logged("Nothing changed. The player is already banned")];
				}
				this.bans.set(target, {
					created: new Date(this.now()).toISOString(),
					expires: "forever",
					name: target,
					reason: reason || "Banned by an operator.",
					source: "Server",
					uuid: offlineUuid(target),
				});
				this.saveJava();
				this.players.delete(target);
				return [
					logged(`Banned ${target}: ${reason || "Banned by an operator."}`),
				];
			}
			case "pardon":
				if (!this.bans.delete(target)) {
					return [logged("Nothing changed. The player isn't banned")];
				}
				this.saveJava();
				return [logged(`Unbanned ${target}`)];
			case "op":
				if (!target) {
					return [logged("Usage: /op <targets>")];
				}
				if (this.ops.has(target)) {
					return [logged("Nothing changed. The player already is an operator")];
				}
				this.ops.set(target, offlineUuid(target));
				this.saveJava();
				return [logged(`Made ${target} a server operator`)];
			case "deop":
				if (!this.ops.delete(target)) {
					return [logged("Nothing changed. The player is not an operator")];
				}
				this.saveJava();
				return [logged(`Made ${target} no longer a server operator`)];
			case "whitelist":
				return this.javaWhitelist(args);
			default:
				return null;
		}
	}

	private javaWhitelist(args: string[]): FakeLine[] {
		const [sub = "", target = ""] = args;
		switch (sub) {
			case "add":
				if (this.whitelist.has(target)) {
					return [logged("Player is already whitelisted")];
				}
				this.whitelist.set(target, offlineUuid(target));
				this.saveJava();
				return [logged(`Added ${target} to the whitelist`)];
			case "remove":
				if (!this.whitelist.delete(target)) {
					return [logged("Player is not whitelisted")];
				}
				this.saveJava();
				return [logged(`Removed ${target} from the whitelist`)];
			case "list":
				return this.whitelist.size === 0
					? [logged("There are no whitelisted players")]
					: [
							logged(
								`There are ${this.whitelist.size} whitelisted player(s): ${[...this.whitelist.keys()].join(", ")}`
							),
						];
			case "on":
				this.whitelistEnabled = true;
				return [logged("Whitelist is now turned on")];
			case "off":
				this.whitelistEnabled = false;
				return [logged("Whitelist is now turned off")];
			default:
				return [logged("Usage: /whitelist (add|remove|list|on|off|reload)")];
		}
	}

	// --- Bedrock ----------------------------------------------------------------

	private bedrock(command: string, args: string[]): FakeLine[] | null {
		const [target = ""] = args;
		switch (command) {
			case "list":
				return [
					logged(
						`There are ${this.players.size}/${this.maxPlayers} players online:`
					),
					plain(this.online.map((p) => p.name).join(", ")),
				];
			case "kick": {
				const player = this.players.get(target);
				if (!player) {
					return [logged("No targets matched selector")];
				}
				const reason = args.slice(1).join(" ");
				this.leave(target, reason);
				return [logged(`Kicked ${target} from the game: '${reason}'`)];
			}
			case "op": {
				const xuid = this.players.get(target)?.xuid;
				if (!xuid) {
					return [logged("No targets matched selector")];
				}
				this.ops.set(target, xuid);
				this.saveBedrock();
				return [logged(`Opped: ${target}`)];
			}
			case "deop":
				if (!this.ops.delete(target)) {
					return [logged(`Could not de-op (already not op): ${target}`)];
				}
				this.saveBedrock();
				return [logged(`De-opped: ${target}`)];
			case "allowlist": {
				const [sub = "", who = ""] = args;
				if (sub === "add") {
					this.whitelist.set(who, this.players.get(who)?.xuid ?? "");
					this.saveBedrock();
					return [logged("Player added to allowlist")];
				}
				if (sub === "remove") {
					this.whitelist.delete(who);
					this.saveBedrock();
					return [logged("Player removed from allowlist")];
				}
				return [logged("Usage: allowlist <add|remove|list> <name>")];
			}
			default:
				return null;
		}
	}

	// --- Source -----------------------------------------------------------------

	private source(command: string, args: string[]): FakeLine[] | null {
		switch (command) {
			case "status":
				return this.flavor === "cs2" ? this.cs2Status() : this.tf2Status();
			case "kick": {
				const target = args.join(" ");
				if (!this.players.has(target)) {
					return [plain(`Can't kick "${target}", no such player`)];
				}
				return this.leave(target, "Kicked from server");
			}
			case "kickid": {
				const [target = "", ...rest] = args;
				const player = this.findPlayer(target);
				if (!player) {
					return [plain(`kickid: no user #${target}`)];
				}
				return this.leave(player.name, rest.join(" ") || "Kicked by Console");
			}
			case "banid": {
				const [, target = "", flag] = args;
				const player = this.findPlayer(target);
				const steamId = player?.steamId ?? target;
				if (!STEAM_ID.test(steamId)) {
					return [plain(`banid: couldn't find ${target}`)];
				}
				this.steamBans.add(steamId);
				const out = [plain(`User ${steamId} was banned permanently.`)];
				if (player && flag === "kick") {
					out.push(...this.leave(player.name, "Banned by server"));
				}
				return out;
			}
			case "removeid": {
				const [target = ""] = args;
				if (!this.steamBans.delete(target)) {
					return [plain(`removeid: couldn't find ${target}`)];
				}
				return [plain(`User ${target} removed from ban list.`)];
			}
			case "writeid":
				this.writeSteamBans();
				return [plain(`Writing ${this.bannedUserCfg}.`)];
			case "listid":
				return this.steamBans.size === 0
					? [plain("ID filter list: empty")]
					: [
							plain(`ID filter list: ${this.steamBans.size} entries`),
							...[...this.steamBans].map((id, i) =>
								plain(`${i + 1} ${id} : permanent`)
							),
						];
			default:
				return null;
		}
	}

	private connectedSeconds(player: FakePlayer): number {
		return Math.max(0, Math.floor((this.now() - player.joinedAt) / 1000));
	}

	private tf2Status(): FakeLine[] {
		const out = [
			`hostname: ${this.serverName}`,
			"version : 8622567/24 8622567 secure",
			"udp/ip  : 0.0.0.0:27015  (public ip: 127.0.0.1)",
			"steamid : [G:1:1234567] (90123456789012345)",
			"account : not logged in  (No account specified)",
			"map     : ctf_2fort at: 0 x, 0 y, 0 z",
			"tags    : alchemy",
			`players : ${this.players.size} humans, 0 bots (${this.maxPlayers} max)`,
			"edicts  : 533 used of 2048 max",
			"# userid name                uniqueid            connected ping loss state  adr",
			...this.online.map(
				(p) =>
					`#     ${String(p.userId).padStart(2)} "${p.name}"  ${p.steamId}  ${clock(this.connectedSeconds(p))}  ${p.ping}  0 active 127.0.0.1:27005`
			),
		];
		return out.map(plain);
	}

	private cs2Status(): FakeLine[] {
		const out = [
			"Server:  Running [0.0.0.0:27015]",
			"Client:  Disconnected",
			"Status : ",
			`  Server name: ${this.serverName}`,
			`players  : ${this.players.size} humans, 0 bots (0/${this.maxPlayers} max) (not hibernating)`,
			"---------spawngroups----",
			"loaded spawngroup(  1)  : SV:  [1: de_dust2 | main lump | mapload]",
			"---------players--------",
			"  id     time ping loss      state   rate adr name",
			"65535 [NoChan]    0    0 challenging      0unknown ''",
			...this.online.map(
				(p) =>
					`${String(p.userId).padStart(6)} ${clock(this.connectedSeconds(p)).padStart(8)} ${String(p.ping).padStart(4)}    0     active 786432 127.0.0.1:27005 '${p.name}'`
			),
			"#end",
		];
		return out.map(plain);
	}
}
