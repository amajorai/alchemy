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
import { escapeHtml, inboxHtml, startMailSink } from "./mail-sink";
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

describe("mail sink inbox (GET /)", () => {
	test("escapes every value and links only http(s) URLs", () => {
		const html = inboxHtml([
			{
				receivedAt: "2026-10-25T10:00:00.000Z",
				subject: '<script>alert("x")</script>',
				text: 'Verify: http://localhost:3000/api/auth/verify-email?token=a&b=<c> or javascript:alert(1) "q"',
				to: "a@example.com",
			},
			{
				html: "<img src=x onerror=alert(1)>",
				receivedAt: "2026-10-25T10:01:00.000Z",
				subject: "Second",
				to: "b@example.com",
			},
		]);
		expect(html).not.toContain("<script>");
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
		expect(html).toContain(
			'<a href="http://localhost:3000/api/auth/verify-email?token=a&amp;b=" rel="noopener noreferrer">'
		);
		expect(html).not.toContain('href="javascript');
		expect(html).toContain("(no text part)");
		// Newest first.
		expect(html.indexOf("Second")).toBeLessThan(html.indexOf("&lt;script"));
		expect(escapeHtml(`'&`)).toBe("&#39;&amp;");
	});

	test("filters by recipient and is served as HTML with a strict CSP", async () => {
		const port = await freePort();
		const sink = await startMailSink(port, {
			hooks: () => [],
			info: { databaseUrl: "mongodb://127.0.0.1:1/x" },
			isReady: () => true,
		});
		try {
			const base = `http://127.0.0.1:${port}`;
			for (const to of ["one@example.com", "two@example.com"]) {
				await fetch(`${base}/`, {
					body: JSON.stringify({ subject: `for ${to}`, text: "hi", to }),
					method: "POST",
				});
			}
			const all = await fetch(`${base}/`);
			expect(all.headers.get("content-type")).toContain("text/html");
			expect(all.headers.get("content-security-policy")).toContain(
				"default-src 'none'"
			);
			const body = await all.text();
			expect(body).toContain("for one@example.com");
			expect(body).toContain("for two@example.com");
			const one = await (await fetch(`${base}/?to=ONE@example.com`)).text();
			expect(one).toContain("for one@example.com");
			expect(one).not.toContain("for two@example.com");
			expect(one).toContain("1 of 2 emails");
		} finally {
			await sink.close();
		}
	});
});
