import { createServer, type Server as NetServer, type Socket } from "node:net";
import { posix } from "node:path";
import type {
	SftpAuthParams,
	SftpAuthResult,
	SftpRuntime,
	SftpStatus,
} from "@alchemy/shared/sftp";
import {
	parseSftpUsername,
	SFTP_AUTH_FAILURES_PER_MINUTE,
	SFTP_MAX_SESSIONS,
	SFTP_PORT,
	SFTP_SESSION_MAX_SECONDS,
} from "@alchemy/shared/sftp";
import type {
	Attributes,
	AuthContext,
	ClientInfo,
	Connection,
	FileEntry,
	Server,
	SFTPWrapper,
} from "ssh2";
import { createLogger } from "../log";
import type { Owner } from "../owner";
import { Mutex } from "../util";
import {
	HelperError,
	type HelperRequest,
	type HelperResult,
	SFTP_READ_MAX_BYTES,
	type SftpAttrs,
	type SftpDirEntry,
	SftpFsHelper,
} from "./helper";
import {
	ensureHostKey,
	type HostKey,
	loadHostKey,
	type Ssh2Module,
} from "./hostkey";

const log = createLogger("sftp");

/** SFTP v3 status codes. */
const STATUS = {
	EOF: 1,
	FAILURE: 4,
	NO_SUCH_FILE: 2,
	OK: 0,
	OP_UNSUPPORTED: 8,
	PERMISSION_DENIED: 3,
} as const;
/** Connections that have not authenticated yet. */
export const SFTP_MAX_PENDING_CONNECTIONS = 32;
/** Unauthenticated connections from one client address (IPv6: per /64). */
export const SFTP_MAX_PENDING_PER_IP = 4;
/**
 * Failed logins per client address (IPv6: per /64) within the last minute,
 * whatever the username, so a username-rotating flood is stopped locally
 * before it drains the control plane's per-server bucket.
 */
export const SFTP_AUTH_FAILURES_PER_IP_PER_MINUTE = 20;
/** An unauthenticated connection is closed after this. */
export const SFTP_AUTH_TIMEOUT_MS = 20_000;
/** A closed connection's socket is destroyed after this if the peer lingers. */
const SOCKET_CLOSE_GRACE_MS = 1000;
/** Password attempts per connection. */
export const SFTP_MAX_AUTH_ATTEMPTS = 3;
const FAILURE_WINDOW_MS = 60_000;
const MAX_TRACKED_FAILURES = 10_000;
const MAX_USERNAME_CHARS = 128;
const MAX_PASSWORD_CHARS = 256;
const IPV4_MAPPED = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;
const EMBEDDED_IPV4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;
const IPV6_GROUPS = 8;
const IPV6_PREFIX_GROUPS = 4;
const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];
const SIX_MONTHS_MS = 182 * 24 * 60 * 60 * 1000;
const FILE_TYPE_MASK = 0o17_0000;
const TYPE_DIR = 0o04_0000;
const TYPE_LINK = 0o12_0000;

/** Failed logins per key (username + ip, or ip alone) within the last minute. */
export class FailureLimiter {
	private readonly failures = new Map<string, number[]>();
	private readonly limit: number;

	constructor(limit = SFTP_AUTH_FAILURES_PER_MINUTE) {
		this.limit = limit;
	}

	private recent(key: string, now: number): number[] {
		const kept = (this.failures.get(key) ?? []).filter(
			(at) => now - at < FAILURE_WINDOW_MS
		);
		if (kept.length === 0) {
			this.failures.delete(key);
		} else {
			this.failures.set(key, kept);
		}
		return kept;
	}

	blocked(key: string, now = Date.now()): boolean {
		return this.recent(key, now).length >= this.limit;
	}

	fail(key: string, now = Date.now()): void {
		if (this.failures.size >= MAX_TRACKED_FAILURES) {
			for (const tracked of [...this.failures.keys()]) {
				this.recent(tracked, now);
			}
			if (this.failures.size >= MAX_TRACKED_FAILURES) {
				const oldest = this.failures.keys().next().value;
				if (oldest !== undefined) {
					this.failures.delete(oldest);
				}
			}
		}
		this.failures.set(key, [...this.recent(key, now), now]);
	}
}

/** Client address without the IPv4-mapped IPv6 prefix. */
export function normalizeIp(ip: string): string {
	return IPV4_MAPPED.exec(ip)?.[1] ?? ip;
}

function ipv6Groups(ip: string): string[] | null {
	const halves = ip.split("::");
	if (halves.length > 2) {
		return null;
	}
	const parse = (part: string): string[] => {
		if (part === "") {
			return [];
		}
		const groups = part.split(":");
		const last = groups.at(-1) ?? "";
		const v4 = EMBEDDED_IPV4.exec(last);
		if (v4) {
			const [a, b, c, d] = v4.slice(1).map(Number);
			groups.splice(
				-1,
				1,
				((a ?? 0) * 256 + (b ?? 0)).toString(16),
				((c ?? 0) * 256 + (d ?? 0)).toString(16)
			);
		}
		return groups;
	};
	const head = parse(halves[0] ?? "");
	const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
	const missing = IPV6_GROUPS - head.length - tail.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) {
		return null;
	}
	return [...head, ...new Array<string>(missing).fill("0"), ...tail];
}

/**
 * Rate-limit key of a client address: IPv4 as is, IPv6 by its /64 prefix
 * (one subscriber usually holds a whole /64).
 */
export function ipRateKey(ip: string): string {
	const address = normalizeIp(ip).split("%")[0] ?? "";
	if (!address.includes(":")) {
		return address;
	}
	const groups = ipv6Groups(address.toLowerCase());
	if (!groups) {
		return address.toLowerCase();
	}
	const prefix = groups
		.slice(0, IPV6_PREFIX_GROUPS)
		.map((group) => Number.parseInt(group || "0", 16).toString(16));
	return `${prefix.join(":")}::/64`;
}

/** Lexical SFTP path normalization, clamped at "/". */
export function normalizeSftpPath(path: string): string {
	const normalized = posix.normalize(`/${path}`);
	const parts: string[] = [];
	for (const segment of normalized.split("/")) {
		if (segment === "..") {
			parts.pop();
		} else if (segment !== "" && segment !== ".") {
			parts.push(segment);
		}
	}
	return `/${parts.join("/")}`;
}

function permissionString(mode: number): string {
	const chars = "rwxrwxrwx";
	let out = "";
	for (let bit = 0; bit < 9; bit += 1) {
		// biome-ignore lint/suspicious/noBitwiseOperators: permission bits
		out += mode & (0o400 >> bit) ? chars[bit] : "-";
	}
	return out;
}

/** `ls -l` style long name (SFTP v3 READDIR). */
export function longName(entry: SftpDirEntry, now = Date.now()): string {
	const { attrs } = entry;
	// biome-ignore lint/suspicious/noBitwiseOperators: file type bits
	const type = attrs.mode & FILE_TYPE_MASK;
	let kind = "-";
	if (type === TYPE_DIR) {
		kind = "d";
	} else if (type === TYPE_LINK) {
		kind = "l";
	}
	const date = new Date(attrs.mtime * 1000);
	const day = String(date.getUTCDate()).padStart(2, " ");
	const recent = Math.abs(now - date.getTime()) < SIX_MONTHS_MS;
	const clock = recent
		? `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`
		: ` ${date.getUTCFullYear()}`;
	return `${kind}${permissionString(attrs.mode)} 1 ${attrs.uid} ${attrs.gid} ${String(attrs.size).padStart(8, " ")} ${MONTHS[date.getUTCMonth()]} ${day} ${clock} ${entry.filename}`;
}

/** Client-facing text of an fs failure, by errno code (never a host path). */
const SYSTEM_ERROR_TEXT: Readonly<Record<string, string>> = {
	EACCES: "Permission denied",
	EEXIST: "File exists",
	EISDIR: "Is a directory",
	ENOENT: "No such file",
	ENOSPC: "The server disk is full",
	ENOTDIR: "Not a directory",
	ENOTEMPTY: "Directory not empty",
	EPERM: "Operation not permitted",
	EROFS: "Read-only file system",
};

/**
 * Status message sent to the SFTP client. The helper's own failures carry
 * fixed, path-free texts; Node fs errors ("ENOENT: no such file or
 * directory, open '/mnt/gamevol/data/…'") would reveal the host path, so
 * they are replaced by a generic text for their code.
 */
export function sftpErrorText(error: unknown): string {
	if (!(error instanceof HelperError)) {
		return "Failure";
	}
	const isSystemError =
		error.message.startsWith(`${error.code}:`) || error.message.includes("/");
	if (!isSystemError) {
		return error.message;
	}
	return SYSTEM_ERROR_TEXT[error.code] ?? "Failure";
}

function statusFor(error: unknown): number {
	const code = error instanceof HelperError ? error.code : "";
	if (code === "ENOENT" || code === "ENOTDIR") {
		return STATUS.NO_SUCH_FILE;
	}
	if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
		return STATUS.PERMISSION_DENIED;
	}
	if (code === "ENOSYS") {
		return STATUS.OP_UNSUPPORTED;
	}
	return STATUS.FAILURE;
}

function handleBuffer(id: number): Buffer {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32BE(id);
	return buffer;
}

function handleId(buffer: Buffer): number {
	return buffer.length === 4 ? buffer.readUInt32BE(0) : 0;
}

function modeOf(attrs: Attributes | undefined): number | null {
	return typeof attrs?.mode === "number" ? attrs.mode : null;
}

interface SessionInfo {
	expires: ReturnType<typeof setTimeout>;
	userId: string;
	write: boolean;
}

interface Conn {
	attempts: number;
	client: Connection;
	helper: Promise<SftpFsHelper> | null;
	ip: string;
	/** `ipRateKey(ip)`: per-address limits. */
	ipKey: string;
	session: SessionInfo | null;
	socket: Socket;
}

/** A TCP connection that has not authenticated yet. */
interface PendingSocket {
	ipKey: string;
	timer: ReturnType<typeof setTimeout>;
}

function peerKey(address: string | undefined, port: number | undefined) {
	return `${address ?? ""}\u0000${port ?? 0}`;
}

export interface SftpServerOptions {
	/** `sftp.auth` through the tunnel. */
	authenticate: (params: SftpAuthParams) => Promise<SftpAuthResult>;
	/** Whether the control plane can authenticate logins right now. */
	canAuthenticate: () => boolean;
	dataDir: string;
	/** True at the DISK_FULL_PERCENT level: writes answer FAILURE. */
	diskFull: () => boolean;
	/** Listen address (default "::", every IPv4 and IPv6 address). */
	host?: string;
	/** Directory of the persisted host key (on the Volume). */
	keyDir: string;
	/** Loads the ssh2 module (tests may inject a failing loader). */
	loadSsh2?: () => Promise<Ssh2Module>;
	maxSessions?: number;
	/** Listener or session count changed (health events). */
	onChange?: () => void;
	owner: () => Owner | null;
}

/**
 * SFTP-only SSH server (v4 F9, feature "sftp"). Password logins are
 * verified by the control plane (`sftp.auth` agent request); there is no
 * shell, exec, pty or forwarding (ssh2 rejects every channel and request
 * without a listener, and only `session` + `sftp` have one). Every file
 * operation runs in a per-connection helper that has dropped to the game
 * uid (see helper.ts); read-only sessions are refused writes in both
 * processes.
 */
export class SftpServer {
	private readonly options: SftpServerOptions;
	private readonly lock = new Mutex();
	private readonly limiter = new FailureLimiter();
	private readonly ipLimiter = new FailureLimiter(
		SFTP_AUTH_FAILURES_PER_IP_PER_MINUTE
	);
	private readonly connections = new Set<Conn>();
	/** Unauthenticated sockets, counted from TCP accept (before the SSH ident). */
	private readonly pending = new Map<Socket, PendingSocket>();
	/** Accepted sockets by remote address + port, to find a Connection's socket. */
	private readonly sockets = new Map<string, Socket>();
	private ssh2: Ssh2Module | null = null;
	private hostKey: HostKey | null = null;
	private fingerprint: string | null = null;
	private server: NetServer | null = null;
	private listeningPort: number | null = null;
	private configuredPort = SFTP_PORT;
	private unavailable = false;

	constructor(options: SftpServerOptions) {
		this.options = options;
	}

	/** Load ssh2 and the existing host key. False when ssh2 cannot load. */
	async init(): Promise<boolean> {
		try {
			this.ssh2 = await (this.options.loadSsh2 ?? (() => import("ssh2")))();
		} catch (error) {
			this.unavailable = true;
			log.warn("SFTP unavailable: the ssh2 module failed to load", error);
			return false;
		}
		const existing = await loadHostKey(this.ssh2, this.options.keyDir);
		this.fingerprint = existing?.fingerprint ?? null;
		this.hostKey = existing;
		return true;
	}

	get available(): boolean {
		return this.ssh2 !== null && !this.unavailable;
	}

	/** Authenticated sessions. */
	get sessions(): number {
		let count = 0;
		for (const conn of this.connections) {
			if (conn.session) {
				count += 1;
			}
		}
		return count;
	}

	/** Accepted sockets that have not authenticated yet. */
	get pendingConnections(): number {
		return this.pending.size;
	}

	status(): SftpStatus {
		return {
			hostKeyFingerprint: this.fingerprint,
			listening: this.listeningPort !== null,
			port: this.listeningPort ?? this.configuredPort,
			sessions: this.sessions,
		};
	}

	/**
	 * Start, stop or move the listener for `runtime` (absent = disabled).
	 * It only listens while the control plane can authenticate logins.
	 */
	apply(runtime: SftpRuntime | undefined): Promise<void> {
		return this.lock.run(async () => {
			const port = runtime?.port ?? SFTP_PORT;
			this.configuredPort = port;
			const wanted =
				(runtime?.enabled ?? false) &&
				this.available &&
				this.options.canAuthenticate();
			if (
				this.listeningPort !== null &&
				(!wanted || this.listeningPort !== port)
			) {
				await this.stopListening();
			}
			if (wanted && this.listeningPort === null) {
				await this.startListening(port);
			}
			this.options.onChange?.();
		});
	}

	/** Close the sessions of `userIds` (every session when omitted). */
	revoke(userIds?: readonly string[]): number {
		let closed = 0;
		for (const conn of this.connections) {
			if (conn.session && (!userIds || userIds.includes(conn.session.userId))) {
				closed += 1;
				this.drop(conn);
			}
		}
		if (closed > 0) {
			log.info("revoked SFTP sessions", { closed });
		}
		return closed;
	}

	/** Stop listening and close every connection. */
	close(): Promise<void> {
		return this.lock.run(() => this.stopListening());
	}

	private async startListening(port: number): Promise<void> {
		const { ssh2 } = this;
		if (!ssh2) {
			return;
		}
		this.hostKey ??= await ensureHostKey(ssh2, this.options.keyDir);
		this.fingerprint = this.hostKey.fingerprint;
		const ssh = new ssh2.Server(
			{ hostKeys: [this.hostKey.privateKey], ident: "AlchemySFTP" },
			(client, info) => this.onConnection(client, info)
		);
		// Our own TCP listener: ssh2 only reports a connection once the client
		// sent its ident, so limits applied there miss idle sockets.
		const server = createServer((socket) => this.onSocket(ssh, socket));
		// Dual-stack by default; IPv4 only where the host has no IPv6.
		const hosts = this.options.host ? [this.options.host] : ["::", "0.0.0.0"];
		let ok = false;
		for (const host of hosts) {
			ok = await listenOn(server, port, host);
			if (ok) {
				break;
			}
		}
		if (!ok) {
			log.error("SFTP listener failed", { hosts, port });
			server.close();
			return;
		}
		server.on("error", (error: Error) =>
			log.warn("SFTP listener error", error)
		);
		this.server = server;
		this.listeningPort = port;
		log.info("SFTP listening", { fingerprint: this.fingerprint, port });
	}

	private async stopListening(): Promise<void> {
		const { server } = this;
		this.server = null;
		this.listeningPort = null;
		for (const conn of this.connections) {
			this.drop(conn);
		}
		for (const socket of [...this.pending.keys(), ...this.sockets.values()]) {
			socket.destroy();
		}
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			log.info("SFTP stopped");
		}
	}

	private drop(conn: Conn): void {
		hardClose(conn.client, conn.socket);
		this.cleanup(conn);
	}

	private release(socket: Socket): void {
		const entry = this.pending.get(socket);
		if (entry) {
			clearTimeout(entry.timer);
			this.pending.delete(socket);
		}
	}

	private onSocket(ssh: Server, socket: Socket): void {
		const address = socket.remoteAddress;
		if (!address) {
			socket.destroy();
			return;
		}
		const ipKey = ipRateKey(address);
		let fromIp = 0;
		for (const entry of this.pending.values()) {
			if (entry.ipKey === ipKey) {
				fromIp += 1;
			}
		}
		if (
			this.pending.size >= SFTP_MAX_PENDING_CONNECTIONS ||
			fromIp >= SFTP_MAX_PENDING_PER_IP ||
			this.ipLimiter.blocked(ipKey)
		) {
			socket.destroy();
			return;
		}
		const peer = peerKey(address, socket.remotePort);
		this.pending.set(socket, {
			ipKey,
			timer: setTimeout(() => socket.destroy(), SFTP_AUTH_TIMEOUT_MS),
		});
		this.sockets.set(peer, socket);
		socket.once("close", () => {
			this.release(socket);
			if (this.sockets.get(peer) === socket) {
				this.sockets.delete(peer);
			}
		});
		// ssh2's types pin an older @types/node Socket; same runtime class.
		ssh.injectSocket(
			socket as unknown as Parameters<Server["injectSocket"]>[0]
		);
	}

	private cleanup(conn: Conn): void {
		if (!this.connections.delete(conn)) {
			return;
		}
		this.release(conn.socket);
		if (conn.session) {
			clearTimeout(conn.session.expires);
		}
		conn.helper?.then(
			(helper) => helper.close(),
			() => undefined
		);
		this.options.onChange?.();
	}

	private onConnection(client: Connection, info: ClientInfo): void {
		const socket = this.sockets.get(peerKey(info.ip, info.port));
		if (!socket) {
			client.on("error", () => undefined);
			client.end();
			return;
		}
		const ip = normalizeIp(info.ip);
		const conn: Conn = {
			attempts: 0,
			client,
			helper: null,
			ip,
			ipKey: ipRateKey(ip),
			session: null,
			socket,
		};
		this.connections.add(conn);
		client.on("authentication", (ctx) => {
			this.onAuthentication(conn, ctx).catch((error) => {
				log.warn("SFTP authentication failed", error);
				safeReject(ctx);
			});
		});
		client.on("ready", () => {
			client.on("session", (accept) => {
				const session = accept();
				session.on("sftp", (acceptSftp) => {
					this.serveSftp(conn, acceptSftp());
				});
			});
		});
		client.on("error", (error) => log.debug("SFTP connection error", error));
		client.on("close", () => this.cleanup(conn));
	}

	private async onAuthentication(conn: Conn, ctx: AuthContext): Promise<void> {
		if (ctx.method !== "password") {
			ctx.reject(["password"]);
			return;
		}
		conn.attempts += 1;
		const key = `${ctx.username}\u0000${conn.ip}`;
		if (this.ipLimiter.blocked(conn.ipKey)) {
			ctx.reject(["password"]);
			return;
		}
		// Malformed usernames never reach the control plane (and its
		// per-server bucket), but count against the client address.
		if (
			ctx.username.length > MAX_USERNAME_CHARS ||
			!parseSftpUsername(ctx.username)
		) {
			this.ipLimiter.fail(conn.ipKey);
			ctx.reject(["password"]);
			return;
		}
		const refuse =
			conn.attempts > SFTP_MAX_AUTH_ATTEMPTS ||
			ctx.password.length === 0 ||
			this.limiter.blocked(key) ||
			!this.options.canAuthenticate() ||
			this.sessions >= (this.options.maxSessions ?? SFTP_MAX_SESSIONS);
		if (refuse) {
			ctx.reject(["password"]);
			return;
		}
		let result: SftpAuthResult;
		try {
			result = await this.options.authenticate({
				password: ctx.password.slice(0, MAX_PASSWORD_CHARS),
				remoteIp: conn.ip.slice(0, 64),
				username: ctx.username,
			});
		} catch (error) {
			// Control plane unreachable: refuse without counting a failure.
			log.warn("SFTP login could not be verified", error);
			ctx.reject(["password"]);
			return;
		}
		if (!result.ok) {
			// Every refusal (rate_limited included) counts against the address.
			this.limiter.fail(key);
			this.ipLimiter.fail(conn.ipKey);
			log.info("SFTP login refused", { ip: conn.ip, reason: result.reason });
			ctx.reject(["password"]);
			return;
		}
		if (
			!this.connections.has(conn) ||
			this.sessions >= (this.options.maxSessions ?? SFTP_MAX_SESSIONS)
		) {
			ctx.reject(["password"]);
			return;
		}
		const lifetime = Math.min(
			result.maxSessionSeconds,
			SFTP_SESSION_MAX_SECONDS
		);
		conn.session = {
			expires: setTimeout(() => this.drop(conn), lifetime * 1000),
			userId: result.userId,
			write: result.permissions.write,
		};
		// Authenticated: no longer counts against the pending caps.
		this.release(conn.socket);
		ctx.accept();
		log.info("SFTP session opened", {
			ip: conn.ip,
			userId: result.userId,
			write: result.permissions.write,
		});
		this.options.onChange?.();
	}

	private helperFor(conn: Conn): Promise<SftpFsHelper> {
		conn.helper ??= SftpFsHelper.start({
			owner: this.options.owner(),
			root: this.options.dataDir,
			write: conn.session?.write ?? false,
		});
		return conn.helper;
	}

	private serveSftp(conn: Conn, sftp: SFTPWrapper): void {
		const { session } = conn;
		if (!session) {
			sftp.end();
			return;
		}
		const run = <T extends HelperResult>(
			reqId: number,
			request: HelperRequest,
			onResult: (result: T) => void,
			mutation = false
		) => {
			if (mutation && !session.write) {
				sftp.status(reqId, STATUS.PERMISSION_DENIED, "Read-only session");
				return;
			}
			if (mutation && this.options.diskFull()) {
				sftp.status(reqId, STATUS.FAILURE, "The server disk is full");
				return;
			}
			this.helperFor(conn)
				.then((helper) => helper.call<T>(request))
				.then(onResult, (error: unknown) => {
					sftp.status(reqId, statusFor(error), sftpErrorText(error));
				})
				.catch((error) => log.debug("SFTP reply failed", error));
		};
		const ok = (reqId: number) => () => sftp.status(reqId, STATUS.OK);
		const attrs = (reqId: number) => (result: SftpAttrs) =>
			sftp.attrs(reqId, result);
		sftp.on("OPEN", (reqId, filename, flags, openAttrs) => {
			run<number>(
				reqId,
				{ flags, mode: modeOf(openAttrs), op: "open", path: filename },
				(id) => sftp.handle(reqId, handleBuffer(id)),
				flags >= 2
			);
		});
		sftp.on("READ", (reqId, handle, offset, length) => {
			run<{ data: string | null }>(
				reqId,
				{
					handle: handleId(handle),
					length: Math.min(length, SFTP_READ_MAX_BYTES),
					offset,
					op: "read",
				},
				({ data }) =>
					data === null
						? sftp.status(reqId, STATUS.EOF)
						: sftp.data(reqId, Buffer.from(data, "base64"))
			);
		});
		sftp.on("WRITE", (reqId, handle, offset, data) => {
			run(
				reqId,
				{
					data: data.toString("base64"),
					handle: handleId(handle),
					offset,
					op: "write",
				},
				ok(reqId),
				true
			);
		});
		sftp.on("FSTAT", (reqId, handle) => {
			run(reqId, { handle: handleId(handle), op: "fstat" }, attrs(reqId));
		});
		sftp.on("FSETSTAT", (reqId, handle, setAttrs) => {
			run(
				reqId,
				{ handle: handleId(handle), mode: modeOf(setAttrs), op: "fsetstat" },
				ok(reqId),
				true
			);
		});
		sftp.on("CLOSE", (reqId, handle) => {
			run(reqId, { handle: handleId(handle), op: "close" }, ok(reqId));
		});
		sftp.on("OPENDIR", (reqId, path) => {
			run<number>(reqId, { op: "opendir", path }, (id) =>
				sftp.handle(reqId, handleBuffer(id))
			);
		});
		sftp.on("READDIR", (reqId, handle) => {
			run<{ entries: SftpDirEntry[] | null }>(
				reqId,
				{ handle: handleId(handle), op: "readdir" },
				({ entries }) =>
					entries === null
						? sftp.status(reqId, STATUS.EOF)
						: sftp.name(
								reqId,
								entries.map(
									(entry): FileEntry => ({
										attrs: entry.attrs,
										filename: entry.filename,
										longname: longName(entry),
									})
								)
							)
			);
		});
		sftp.on("STAT", (reqId, path) => {
			run(reqId, { op: "stat", path }, attrs(reqId));
		});
		sftp.on("LSTAT", (reqId, path) => {
			run(reqId, { op: "lstat", path }, attrs(reqId));
		});
		sftp.on("SETSTAT", (reqId, path, setAttrs) => {
			run(
				reqId,
				{ mode: modeOf(setAttrs), op: "setstat", path },
				ok(reqId),
				true
			);
		});
		sftp.on("REMOVE", (reqId, path) => {
			run(reqId, { op: "remove", path }, ok(reqId), true);
		});
		sftp.on("RMDIR", (reqId, path) => {
			run(reqId, { op: "rmdir", path }, ok(reqId), true);
		});
		sftp.on("MKDIR", (reqId, path, mkdirAttrs) => {
			run(
				reqId,
				{ mode: modeOf(mkdirAttrs), op: "mkdir", path },
				ok(reqId),
				true
			);
		});
		sftp.on("RENAME", (reqId, from, to) => {
			run(reqId, { from, op: "rename", to }, ok(reqId), true);
		});
		sftp.on("REALPATH", (reqId, path) => {
			const filename = normalizeSftpPath(path);
			sftp.name(reqId, [
				{ attrs: {} as Attributes, filename, longname: filename },
			]);
		});
		sftp.on("SYMLINK", (reqId) => {
			sftp.status(
				reqId,
				STATUS.PERMISSION_DENIED,
				"Symbolic links cannot be created"
			);
		});
	}
}

function listenOn(
	server: NetServer,
	port: number,
	host: string
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const onError = (error: Error) => {
			log.debug("SFTP listen failed", { error: error.message, host, port });
			resolve(false);
		};
		server.once("error", onError);
		server.listen(port, host, () => {
			server.off("error", onError);
			resolve(true);
		});
	});
}

/**
 * `Connection.end()` only half-closes the socket, so a peer that never
 * answers the FIN (an idle flood socket) would keep it open forever: the
 * socket is destroyed after a short grace that lets the disconnect flush.
 */
function hardClose(client: Connection, socket: Socket): void {
	try {
		client.end();
	} catch {
		// already closed
	}
	setTimeout(() => socket.destroy(), SOCKET_CLOSE_GRACE_MS).unref?.();
}

function safeReject(ctx: AuthContext): void {
	try {
		ctx.reject(["password"]);
	} catch {
		// connection already gone
	}
}
