import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { SftpAuthParams, SftpAuthResult } from "@alchemy/shared/sftp";
import {
	SFTP_FINGERPRINT_PATTERN,
	SFTP_HOST_KEY_FILE,
	SFTP_ID_ALPHABET,
} from "@alchemy/shared/sftp";
import { Client, type SFTPWrapper } from "ssh2";
import { parseOwner } from "../src/owner";
import { HelperError } from "../src/sftp/helper";
import { fingerprintOf, generateHostKey } from "../src/sftp/hostkey";
import {
	FailureLimiter,
	ipRateKey,
	longName,
	normalizeSftpPath,
	SFTP_AUTH_FAILURES_PER_IP_PER_MINUTE,
	SFTP_MAX_PENDING_PER_IP,
	SftpServer,
	sftpErrorText,
} from "../src/sftp/server";
import { rootTestMode, tempDir } from "./helpers";

const IS_ROOT = rootTestMode();
const OWNER = parseOwner(IS_ROOT ? "1000:1000" : "");
const PERMISSION_DENIED = 3;
const NO_SUCH_FILE = 2;

const USERS: Record<
	string,
	{ password: string; userId: string; write: boolean }
> = {
	"aaaaaaaa.mc-test": { password: "writer-pw", userId: "usr_w", write: true },
	"bbbbbbbb.mc-test": { password: "reader-pw", userId: "usr_r", write: false },
};

let base = "";
let dataDir = "";
let cleanup: () => Promise<void> = async () => undefined;
let server: SftpServer | null = null;
let port = 0;
let authCalls = 0;
let diskFull = false;
const clients: Client[] = [];

function randomPort(): number {
	return 20_000 + Math.floor(Math.random() * 30_000);
}

async function authenticate(params: SftpAuthParams): Promise<SftpAuthResult> {
	authCalls += 1;
	// The control plane answers asynchronously.
	await Bun.sleep(1);
	const user = USERS[params.username];
	if (!user || user.password !== params.password) {
		return { ok: false, reason: "invalid_credentials" };
	}
	return {
		maxSessionSeconds: 3600,
		ok: true,
		permissions: { read: true, write: user.write },
		userId: user.userId,
	};
}

function newServer(): SftpServer {
	return new SftpServer({
		authenticate,
		canAuthenticate: () => true,
		dataDir,
		diskFull: () => diskFull,
		host: "127.0.0.1",
		keyDir: join(base, "keys"),
		owner: () => OWNER,
	});
}

async function startServer(): Promise<SftpServer> {
	const instance = newServer();
	expect(await instance.init()).toBe(true);
	for (let attempt = 0; attempt < 5; attempt += 1) {
		port = randomPort();
		await instance.apply({ enabled: true, port });
		if (instance.status().listening) {
			return instance;
		}
	}
	throw new Error("could not bind a test port");
}

function connect(
	username: string,
	password: string,
	localAddress?: string
): Promise<Client> {
	return new Promise((resolve, reject) => {
		const client = new Client();
		clients.push(client);
		client
			.on("ready", () => resolve(client))
			.on("error", reject)
			.on("close", () => reject(new Error("closed")))
			.connect({
				host: "127.0.0.1",
				hostVerifier: () => true,
				localAddress,
				password,
				port,
				readyTimeout: 10_000,
				username,
			});
	});
}

/** Poll `predicate` until it holds; throws after `timeoutMs`. */
async function waitUntil(
	predicate: () => boolean,
	timeoutMs = 5000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for the condition");
		}
		await Bun.sleep(5);
	}
}

/** A raw TCP socket that never starts the SSH handshake. */
async function idleSocket(): Promise<{
	closed: Promise<void>;
	end: () => void;
}> {
	let onClose: () => void = () => undefined;
	const closed = new Promise<void>((resolve) => {
		onClose = resolve;
	});
	const socket = await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			close: () => onClose(),
			data: () => undefined,
			end: () => onClose(),
		},
	});
	return { closed, end: () => socket.terminate() };
}

function sftpOf(client: Client): Promise<SFTPWrapper> {
	return new Promise((resolve, reject) => {
		client.sftp((error, sftp) => (error ? reject(error) : resolve(sftp)));
	});
}

function call<T>(
	fn: (cb: (error: Error | null | undefined, value?: T) => void) => void
): Promise<T> {
	return new Promise((resolve, reject) => {
		fn((error, value) => (error ? reject(error) : resolve(value as T)));
	});
}

async function session(username: string): Promise<SFTPWrapper> {
	const user = USERS[username];
	return sftpOf(await connect(username, user?.password ?? ""));
}

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	await chmod(base, 0o755);
	dataDir = join(base, "data");
	await mkdir(join(dataDir, "world"), { recursive: true });
	await writeFile(join(dataDir, "server.properties"), "motd=hello\n");
	await writeFile(join(dataDir, "world/level.dat"), "level");
	await writeFile(join(dataDir, "notes.txt.alchemy-upload-abc"), "internal");
	await symlink("/etc", join(dataDir, "escape"));
	if (IS_ROOT) {
		Bun.spawnSync(["chown", "-R", "1000:1000", dataDir]);
	}
	authCalls = 0;
	diskFull = false;
	server = await startServer();
});

afterEach(async () => {
	for (const client of clients.splice(0)) {
		client.end();
	}
	await server?.close();
	server = null;
	await cleanup();
});

describe("sftp server", () => {
	test("serves reads and writes inside the data root as the game user", async () => {
		const sftp = await session("aaaaaaaa.mc-test");
		const names = await call<{ filename: string }[]>((cb) =>
			sftp.readdir("/", cb)
		);
		expect(names.map((entry) => entry.filename).sort()).toEqual([
			"escape",
			"server.properties",
			"world",
		]);
		const content = await call<Buffer>((cb) =>
			sftp.readFile("/server.properties", cb)
		);
		expect(content.toString()).toBe("motd=hello\n");
		const big = Buffer.alloc(3 * 1024 * 1024 + 11, 7);
		await call((cb) => sftp.writeFile("/world/big.bin", big, cb));
		expect((await readFile(join(dataDir, "world/big.bin"))).equals(big)).toBe(
			true
		);
		await call((cb) => sftp.mkdir("/plugins", cb));
		await call((cb) => sftp.rename("/world/big.bin", "/plugins/big.bin", cb));
		const st = await stat(join(dataDir, "plugins/big.bin"));
		if (OWNER) {
			expect(st.uid).toBe(OWNER.uid);
		}
		await call((cb) => sftp.unlink("/plugins/big.bin", cb));
		await call((cb) => sftp.rmdir("/plugins", cb));
		expect(server?.status()).toMatchObject({
			listening: true,
			port,
			sessions: 1,
		});
	});

	test("never leaves the data root", async () => {
		const sftp = await session("aaaaaaaa.mc-test");
		await expect(
			call((cb) => sftp.readdir("/escape", cb))
		).rejects.toMatchObject({ code: PERMISSION_DENIED });
		await expect(
			call((cb) => sftp.readFile("/escape/hostname", cb))
		).rejects.toMatchObject({ code: PERMISSION_DENIED });
		await expect(
			call((cb) => sftp.writeFile("/escape/evil", "x", cb))
		).rejects.toMatchObject({ code: PERMISSION_DENIED });
		// `..` is clamped at the root, and the error never names a host path.
		const clamped: unknown = await call((cb) =>
			sftp.readFile("/../../etc/hostname", cb)
		).catch((error: unknown) => error);
		expect(clamped).toMatchObject({ code: NO_SUCH_FILE });
		expect(String((clamped as Error).message)).not.toContain("/");
		await expect(
			call((cb) => sftp.symlink("/etc/passwd", "/link", cb))
		).rejects.toMatchObject({ code: PERMISSION_DENIED });
		await expect(
			call((cb) => sftp.readFile("/notes.txt.alchemy-upload-abc", cb))
		).rejects.toMatchObject({ code: NO_SUCH_FILE });
		// The link itself may be inspected and removed, never followed.
		const linkStat = await call<{ isSymbolicLink: () => boolean }>((cb) =>
			sftp.lstat("/escape", cb)
		);
		expect(linkStat.isSymbolicLink()).toBe(true);
		const real = await call<string>((cb) => sftp.realpath("../a/./b/..", cb));
		expect(real).toBe("/a");
	});

	test("read-only sessions cannot change anything", async () => {
		const sftp = await session("bbbbbbbb.mc-test");
		const content = await call<Buffer>((cb) =>
			sftp.readFile("/world/level.dat", cb)
		);
		expect(content.toString()).toBe("level");
		for (const attempt of [
			(cb: (error?: Error | null) => void) =>
				sftp.writeFile("/new.txt", "x", cb),
			(cb: (error?: Error | null) => void) => sftp.mkdir("/dir", cb),
			(cb: (error?: Error | null) => void) =>
				sftp.unlink("/server.properties", cb),
			(cb: (error?: Error | null) => void) =>
				sftp.rename("/server.properties", "/x", cb),
			(cb: (error?: Error | null) => void) =>
				sftp.chmod("/server.properties", 0o777, cb),
		]) {
			await expect(call(attempt)).rejects.toMatchObject({
				code: PERMISSION_DENIED,
			});
		}
		expect(await lstat(join(dataDir, "server.properties"))).toBeTruthy();
	});

	test("writes fail while the disk is full", async () => {
		const sftp = await session("aaaaaaaa.mc-test");
		diskFull = true;
		await expect(
			call((cb) => sftp.writeFile("/full.txt", "x", cb))
		).rejects.toMatchObject({ code: 4 });
	});

	test("revoke closes the user's sessions", async () => {
		const writer = await connect("aaaaaaaa.mc-test", "writer-pw");
		const reader = await connect("bbbbbbbb.mc-test", "reader-pw");
		const closed = new Promise<void>((resolve) =>
			writer.on("close", () => resolve())
		);
		expect(server?.status().sessions).toBe(2);
		expect(server?.revoke(["usr_w"])).toBe(1);
		await closed;
		expect(server?.status().sessions).toBe(1);
		await sftpOf(reader);
		expect(server?.revoke()).toBe(1);
	});

	test("refuses bad passwords, rate limits and offers no shell", async () => {
		await expect(connect("aaaaaaaa.mc-test", "wrong")).rejects.toThrow();
		expect(authCalls).toBe(1);
		for (let i = 0; i < 4; i += 1) {
			await expect(connect("aaaaaaaa.mc-test", "wrong")).rejects.toThrow();
		}
		expect(authCalls).toBe(5);
		// Blocked locally now, even with the right password.
		await expect(connect("aaaaaaaa.mc-test", "writer-pw")).rejects.toThrow();
		expect(authCalls).toBe(5);

		const client = await connect("bbbbbbbb.mc-test", "reader-pw");
		await expect(
			new Promise((resolve, reject) => {
				client.exec("id", (error, stream) =>
					error ? reject(error) : resolve(stream)
				);
			})
		).rejects.toThrow();
		await expect(
			new Promise((resolve, reject) => {
				client.shell((error, stream) =>
					error ? reject(error) : resolve(stream)
				);
			})
		).rejects.toThrow();
	});

	test("username-rotating floods are blocked per address, not per server", async () => {
		// Malformed usernames never reach the control plane.
		await expect(connect("root", "x")).rejects.toThrow();
		await expect(connect("admin.", "x")).rejects.toThrow();
		expect(authCalls).toBe(0);
		// Well-formed but random usernames: each costs one control-plane call
		// until the address is blocked.
		const malformed = 2;
		for (
			let flood = 0;
			flood < SFTP_AUTH_FAILURES_PER_IP_PER_MINUTE - malformed;
			flood += 1
		) {
			const id = `${SFTP_ID_ALPHABET[flood] ?? "z"}`.repeat(8);
			await expect(connect(`${id}.mc-test`, "guess")).rejects.toThrow();
		}
		expect(authCalls).toBe(SFTP_AUTH_FAILURES_PER_IP_PER_MINUTE - malformed);
		const spent = authCalls;
		await expect(connect("cccccccc.mc-test", "guess")).rejects.toThrow();
		await expect(connect("aaaaaaaa.mc-test", "writer-pw")).rejects.toThrow();
		expect(authCalls).toBe(spent);
		expect(spent).toBeLessThanOrEqual(SFTP_AUTH_FAILURES_PER_IP_PER_MINUTE);
		// Another address still logs in.
		const other = await connect("aaaaaaaa.mc-test", "writer-pw", "127.0.0.2");
		await sftpOf(other);
		expect(authCalls).toBe(spent + 1);
	});

	test("caps pending connections per address", async () => {
		const idle = await Promise.all(
			Array.from({ length: SFTP_MAX_PENDING_PER_IP }, () => idleSocket())
		);
		await waitUntil(
			() => server?.pendingConnections === SFTP_MAX_PENDING_PER_IP
		);
		const extra = await idleSocket();
		// The over-cap socket is closed right away.
		await extra.closed;
		await expect(connect("aaaaaaaa.mc-test", "writer-pw")).rejects.toThrow();
		// Other addresses are unaffected.
		await sftpOf(await connect("aaaaaaaa.mc-test", "writer-pw", "127.0.0.2"));
		for (const socket of idle) {
			socket.end();
		}
		await waitUntil(() => server?.pendingConnections === 0);
		await sftpOf(await connect("aaaaaaaa.mc-test", "writer-pw"));
	});

	test("persists the host key and stops when disabled", async () => {
		const status = server?.status();
		expect(status?.hostKeyFingerprint).toMatch(SFTP_FINGERPRINT_PATTERN);
		const key = await stat(join(base, "keys", SFTP_HOST_KEY_FILE));
		// biome-ignore lint/suspicious/noBitwiseOperators: permission bits
		expect(key.mode & 0o777).toBe(0o600);
		await server?.apply({ enabled: false, port });
		expect(server?.status().listening).toBe(false);
		const again = newServer();
		await again.init();
		expect(again.status().hostKeyFingerprint).toBe(
			status?.hostKeyFingerprint ?? ""
		);
	});

	test("does not listen while the control plane cannot authenticate", async () => {
		await server?.close();
		const offline = new SftpServer({
			authenticate,
			canAuthenticate: () => false,
			dataDir,
			diskFull: () => false,
			host: "127.0.0.1",
			keyDir: join(base, "keys"),
			owner: () => OWNER,
		});
		await offline.init();
		await offline.apply({ enabled: true, port: randomPort() });
		expect(offline.status().listening).toBe(false);
		const unavailable = new SftpServer({
			authenticate,
			canAuthenticate: () => true,
			dataDir,
			diskFull: () => false,
			keyDir: join(base, "keys"),
			loadSsh2: () => Promise.reject(new Error("no module")),
			owner: () => OWNER,
		});
		expect(await unavailable.init()).toBe(false);
		expect(unavailable.available).toBe(false);
	});
});

describe("sftp helpers", () => {
	test("path normalization, long names and the failure limiter", () => {
		expect(normalizeSftpPath("")).toBe("/");
		expect(normalizeSftpPath("/a/../../b/./c/")).toBe("/b/c");
		expect(
			longName(
				{
					attrs: {
						atime: 0,
						gid: 1000,
						mode: 0o04_0755,
						mtime: Date.UTC(2026, 9, 24, 7, 5) / 1000,
						size: 4096,
						uid: 1000,
					},
					filename: "world",
				},
				Date.UTC(2026, 9, 24)
			)
		).toBe("drwxr-xr-x 1 1000 1000     4096 Oct 24 07:05 world");
		const limiter = new FailureLimiter(2);
		limiter.fail("k", 0);
		expect(limiter.blocked("k", 1)).toBe(false);
		limiter.fail("k", 2);
		expect(limiter.blocked("k", 3)).toBe(true);
		expect(limiter.blocked("k", 70_000)).toBe(false);
		expect(ipRateKey("203.0.113.7")).toBe("203.0.113.7");
		expect(ipRateKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
		expect(ipRateKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
		expect(ipRateKey("2001:0DB8:0001:0002:ffff:1:2:3")).toBe(
			"2001:db8:1:2::/64"
		);
		expect(ipRateKey("2001:db8::1%eth0")).toBe("2001:db8:0:0::/64");
		expect(ipRateKey("::1")).toBe("0:0:0:0::/64");
		expect(ipRateKey("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
	});

	test("client error texts never reveal host paths", () => {
		expect(
			sftpErrorText(
				new HelperError(
					"ENOENT",
					"ENOENT: no such file or directory, open '/mnt/gamevol/data/etc/passwd'"
				)
			)
		).toBe("No such file");
		expect(
			sftpErrorText(
				new HelperError("EBUSY", "EBUSY: resource busy, rmdir '/x'")
			)
		).toBe("Failure");
		expect(
			sftpErrorText(
				new HelperError("EACCES", "Path leads outside the server files")
			)
		).toBe("Path leads outside the server files");
		expect(sftpErrorText(new Error("/secret/path"))).toBe("Failure");
	});
});

describe("sftp host keys", () => {
	test("generated keys always parse and sign", async () => {
		const ssh2 = await import("ssh2");
		for (let i = 0; i < 200; i += 1) {
			const key = generateHostKey(ssh2);
			expect(fingerprintOf(ssh2, key.privateKey)).toBe(key.fingerprint);
			expect(key.fingerprint).toMatch(SFTP_FINGERPRINT_PATTERN);
		}
	});
});
