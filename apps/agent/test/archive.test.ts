import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { FileManager } from "../src/fs";
import { exec } from "../src/util";
import { tempDir } from "./helpers";

let base = "";
let root = "";
let cleanup: () => Promise<void> = async () => undefined;
let files: FileManager;

beforeEach(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	base = t.dir;
	root = join(base, "data");
	await mkdir(root);
	files = new FileManager(root, () => null);
});
afterEach(() => cleanup());

/** Build a zip with arbitrary member names via python's zipfile (zip(1) refuses ../). */
async function craftZip(
	path: string,
	members: Record<string, string>,
	links: Record<string, string> = {}
) {
	const script = `
import sys, zipfile, json
members = json.loads(sys.argv[2]); links = json.loads(sys.argv[3])
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for name, target in links.items():
        info = zipfile.ZipInfo(name)
        info.external_attr = (0o120777 << 16)
        info.create_system = 3
        z.writestr(info, target)
    for name, data in members.items():
        z.writestr(name, data)
`;
	const result = await exec([
		"python3",
		"-I",
		"-c",
		script,
		path,
		JSON.stringify(members),
		JSON.stringify(links),
	]);
	expect(result.code).toBe(0);
}

describe("extract", () => {
	test("rejects zip-slip member names", async () => {
		await craftZip(join(root, "evil.zip"), {
			"../evil.txt": "pwned",
			"ok.txt": "ok",
		});
		const error = await files
			.extract("evil.zip", "out")
			.catch((e: unknown) => e);
		expect((error as { code: string }).code).toBe("invalid_params");
		expect(existsSync(join(base, "evil.txt"))).toBe(false);
		expect(existsSync(join(root, "out", "ok.txt"))).toBe(false);
	});

	test("rejects absolute member names in tar", async () => {
		await writeFile(join(base, "abs.txt"), "x");
		const result = await exec([
			"tar",
			"-czf",
			join(root, "abs.tar.gz"),
			"-P",
			join(base, "abs.txt"),
		]);
		expect(result.code).toBe(0);
		const error = await files
			.extract("abs.tar.gz", "")
			.catch((e: unknown) => e);
		expect((error as { code: string }).code).toBe("invalid_params");
	});

	test("drops symlinks pointing outside and never writes through them", async () => {
		await mkdir(join(base, "victim"));
		await craftZip(
			join(root, "links.zip"),
			{ "good.txt": "fine", "sub/inner.txt": "inner" },
			{
				"evil-link": "/etc",
				"good-link": "good.txt",
				"rel-escape": "../../victim",
			}
		);
		await files.extract("links.zip", "out");
		const out = join(root, "out");
		expect(await readFile(join(out, "good.txt"), "utf8")).toBe("fine");
		expect(existsSync(join(out, "evil-link"))).toBe(false);
		expect(existsSync(join(out, "rel-escape"))).toBe(false);
		expect((await lstat(join(out, "good-link"))).isSymbolicLink()).toBe(true);
		expect(await readdir(join(base, "victim"))).toEqual([]);
		// No staging directories left behind.
		expect(
			(await readdir(root)).some((n) => n.includes(".alchemy-extract-"))
		).toBe(false);
	});

	test("tar symlink + write-through attack does not escape", async () => {
		const stage = join(base, "stage");
		await mkdir(stage);
		await symlink(join(base, "victim2"), join(stage, "link"));
		await mkdir(join(base, "victim2"));
		// Archive: link -> outside dir, then a file "link/pwn.txt".
		await exec(["tar", "-cf", join(root, "attack.tar"), "-C", stage, "link"]);
		const s2 = join(base, "stage2");
		await mkdir(join(s2, "link"), { recursive: true });
		await writeFile(join(s2, "link", "pwn.txt"), "pwned");
		await exec([
			"tar",
			"-rf",
			join(root, "attack.tar"),
			"-C",
			s2,
			"link/pwn.txt",
		]);
		await files.extract("attack.tar", "out").catch(() => undefined);
		expect(existsSync(join(base, "victim2", "pwn.txt"))).toBe(false);
	});

	test("compress + extract round trip (tar.gz and zip)", async () => {
		await mkdir(join(root, "world", "region"), { recursive: true });
		await writeFile(join(root, "world", "level.dat"), "level");
		await writeFile(join(root, "server.properties"), "motd=hi");
		for (const ext of ["tar.gz", "zip"]) {
			await files.compress(["world", "server.properties"], `backup.${ext}`);
			await files.extract(`backup.${ext}`, `restored-${ext}`);
			expect(
				await readFile(
					join(root, `restored-${ext}`, "world", "level.dat"),
					"utf8"
				)
			).toBe("level");
			expect(
				await readFile(
					join(root, `restored-${ext}`, "server.properties"),
					"utf8"
				)
			).toBe("motd=hi");
		}
		const error = await files
			.compress(["world"], "backup.zip")
			.catch((e: unknown) => e);
		expect((error as { code: string }).code).toBe("already_exists");
	});
});
