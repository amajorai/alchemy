import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { linksIn } from "../lib/mail";
import { API_URL, DOCS_URL, WEB_URL } from "./config";
import {
	apiValues,
	envFileKeys,
	isolatedEnv,
	productionBuildCommand,
	productionBuildEnv,
	webValues,
} from "./env";
import { startMailSink } from "./mail-sink";
import { freePort } from "./net";

describe("env isolation", () => {
	test("envFileKeys reads KEY= lines and ignores comments", () => {
		expect(
			envFileKeys('# @optional\nFOO=\n  BAR=1\n# BAZ=2\nlower=3\nQUX="x"')
		).toEqual(["FOO", "BAR", "QUX"]);
	});

	test("schema keys never leak from the host; .env-only keys are shadowed", async () => {
		const dir = await mkdtemp(join(tmpdir(), "e2e-env-"));
		try {
			await writeFile(join(dir, ".env.schema"), "HCLOUD_TOKEN=\nPORT=3000\n");
			await writeFile(join(dir, ".env"), "POLAR_ACCESS_TOKEN=real\n");
			process.env.HCLOUD_TOKEN = "host-secret";
			const env = isolatedEnv({
				dotEnvPath: join(dir, ".env"),
				schemaPath: join(dir, ".env.schema"),
				values: { PORT: "3100" },
			});
			expect(env.HCLOUD_TOKEN).toBeUndefined();
			expect(env.POLAR_ACCESS_TOKEN).toBe("");
			expect(env.PORT).toBe("3100");
			expect(env.PATH).toBe(process.env.PATH);
		} finally {
			delete process.env.HCLOUD_TOKEN;
			await rm(dir, { force: true, recursive: true });
		}
	});

	test("the API runs locally with billing off and fresh secrets per run", () => {
		const input = {
			caBundlePath: "/ca.pem",
			databaseUrl: "mongodb://x/db",
			repoRoot: "/r",
		};
		const a = apiValues(input);
		const b = apiValues(input);
		expect(a.PROVISIONER_DRIVER).toBe("local");
		expect(a.BILLING_MODE).toBe("disabled");
		expect(a.NODE_ENV).not.toBe("production");
		expect(a.BETTER_AUTH_SECRET).toHaveLength(64);
		expect(a.BETTER_AUTH_SECRET).not.toBe(b.BETTER_AUTH_SECRET);
	});
});

describe("web build env (v6 CI-6)", () => {
	test("docs links point at the local docs URL, explicitly allowed", () => {
		expect(DOCS_URL).toBe("http://localhost:4000");
		expect(productionBuildEnv()).toEqual({
			ALLOW_LOCAL_DOCS_URL: "1",
			NEXT_PUBLIC_DOCS_URL: DOCS_URL,
			NEXT_PUBLIC_SERVER_URL: API_URL,
			NEXT_PUBLIC_SITE_URL: WEB_URL,
		});
		expect(webValues()).toMatchObject(productionBuildEnv());
		expect(productionBuildCommand()).toEndWith(" bun run --cwd apps/web build");
		expect(productionBuildCommand()).toContain(
			`NEXT_PUBLIC_DOCS_URL=${DOCS_URL}`
		);
	});
});

describe("mail sink", () => {
	test("stores posted emails and filters them by recipient", async () => {
		const port = await freePort();
		let ready = false;
		const sink = await startMailSink(port, {
			hooks: () => [],
			info: { databaseUrl: "mongodb://127.0.0.1:1/x" },
			isReady: () => ready,
		});
		try {
			const base = `http://127.0.0.1:${port}`;
			expect((await fetch(`${base}/ready`)).status).toBe(503);
			ready = true;
			expect((await fetch(`${base}/ready`)).status).toBe(200);
			const post = await fetch(`${base}/`, {
				body: JSON.stringify({
					subject: "Verify",
					text: "Open http://localhost:3100/api/auth/verify-email?token=abc&callbackURL=%2F now",
					to: "A@Example.com",
				}),
				headers: { "Content-Type": "application/json" },
				method: "POST",
			});
			expect(post.status).toBe(200);
			const bad = await fetch(`${base}/`, { body: "{}", method: "POST" });
			expect(bad.status).toBe(400);
			const mails = (await (
				await fetch(`${base}/messages?to=a@example.com`)
			).json()) as { text: string }[];
			expect(mails).toHaveLength(1);
			expect(linksIn(mails[0]?.text ?? "")).toEqual([
				"http://localhost:3100/api/auth/verify-email?token=abc&callbackURL=%2F",
			]);
			expect(
				await (await fetch(`${base}/messages?to=b@example.com`)).json()
			).toEqual([]);
		} finally {
			await sink.close();
		}
	});
});
