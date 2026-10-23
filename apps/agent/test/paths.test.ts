import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentError } from "../src/errors";
import { resolveSafePath } from "../src/paths";
import { tempDir } from "./helpers";

let root = "";
let outside = "";
let cleanup: () => Promise<void> = async () => undefined;

async function expectInvalid(rel: string, follow = true): Promise<void> {
	const error = await resolveSafePath(root, rel, { followFinal: follow }).catch(
		(e: unknown) => e
	);
	expect(error).toBeInstanceOf(AgentError);
	expect((error as AgentError).code).toBe("invalid_path");
}

beforeAll(async () => {
	const t = await tempDir();
	({ cleanup } = t);
	root = join(t.dir, "data");
	outside = join(t.dir, "outside");
	await mkdir(join(root, "plugins"), { recursive: true });
	await mkdir(outside);
	await writeFile(join(outside, "secret.txt"), "top secret");
	await writeFile(join(root, "plugins", "a.yml"), "a: 1");
	await symlink(outside, join(root, "escape"));
	await symlink("/etc/passwd", join(root, "passwd"));
	await symlink("plugins", join(root, "inside-link"));
	await symlink(join(outside, "missing"), join(root, "dangling"));
});

afterAll(() => cleanup());

describe("resolveSafePath", () => {
	test("resolves normal relative paths", async () => {
		expect(await resolveSafePath(root, "plugins/a.yml")).toEqual({
			abs: join(root, "plugins", "a.yml"),
			rel: "plugins/a.yml",
		});
		expect(await resolveSafePath(root, "")).toEqual({ abs: root, rel: "" });
		expect((await resolveSafePath(root, "./plugins//new/file.txt")).rel).toBe(
			"plugins/new/file.txt"
		);
	});

	test("rejects .. escapes", async () => {
		await expectInvalid("..");
		await expectInvalid("../outside/secret.txt");
		await expectInvalid("plugins/../../outside");
		await expectInvalid("plugins/..");
	});

	test("rejects absolute paths and NUL bytes", async () => {
		await expectInvalid("/etc/passwd");
		await expectInvalid("\\etc");
		await expectInvalid("plugins/a.yml\0.txt");
	});

	test("rejects symlinks escaping the root", async () => {
		await expectInvalid("escape");
		await expectInvalid("escape/secret.txt");
		await expectInvalid("escape/new-file.txt");
		await expectInvalid("passwd");
		await expectInvalid("dangling");
	});

	test("allows symlinks inside the root and lstat-style resolution", async () => {
		expect((await resolveSafePath(root, "inside-link/a.yml")).abs).toBe(
			join(root, "plugins", "a.yml")
		);
		// followFinal=false addresses the link itself (so it can be deleted).
		expect(
			(await resolveSafePath(root, "escape", { followFinal: false })).abs
		).toBe(join(root, "escape"));
		await expectInvalid("escape/secret.txt", false);
	});
});
