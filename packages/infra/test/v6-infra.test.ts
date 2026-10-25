import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	EGRESS_ENV_PATH,
	SNAT_CHAIN,
	SNAT_ENV_KEY,
} from "@alchemy/shared/fleet";
import { GAMES } from "@alchemy/shared/games";
import {
	LOG_DRAIN_OPTIONAL_ENV,
	LOG_DRAIN_REQUIRED_ENV,
	METRICS_PATH,
} from "@alchemy/shared/observability";
import { GAME_NETWORK_SUBNET } from "@alchemy/shared/protocol";
import { spawnSync } from "bun";

import {
	egressEnv,
	egressScript,
	FLOATING_IP_NETPLAN_PATH,
	GAME_DOCKER_SUBNET,
	gameServerUserData,
} from "../src/cloud-init";
import {
	collectApiEnv,
	collectWebEnv,
	OBSERVABILITY_PASSTHROUGH,
	observabilityWarnings,
	readPlatformInputs,
	WAKER_LOCATIONS_ENV,
	wakerLocationsEnv,
} from "../src/platform";
import {
	API_PORT,
	CADDY_METRICS_PATH,
	renderCaddyfile,
} from "../src/platform-supervisor";

const repoRoot = resolve(import.meta.dir, "../../..");
const javaImage = GAMES["minecraft-java"].image;
const FLOATING_IPV4 = "203.0.113.7";
const SNAT_JUMP = `-A POSTROUTING -j ${SNAT_CHAIN}`;
const DOCKER_MASQUERADE = `-A POSTROUTING -s ${GAME_NETWORK_SUBNET} ! -o alchemy0 -j MASQUERADE`;
const SNAT_RULE = `-A ${SNAT_CHAIN} -s ${GAME_NETWORK_SUBNET} ! -d ${GAME_NETWORK_SUBNET} -j SNAT --to-source ${FLOATING_IPV4}`;
const WORKFLOWS = [
	"platform.yml",
	"platform-scheduled.yml",
	"docs.yml",
	"image-digests.yml",
] as const;
const USES = /^\s*-?\s*uses:\s*([^@\s]+)@(\S+)/gm;
const RUNS_ON = /^\s*runs-on:\s*(\S+)/gm;
const CRON = /- cron: "([^"]+)"/g;
const READ_ONLY = /read-only/i;
const NETPLAN_ADDRESS = /^ {8}- \$\{FLOATING_IPV4\}\/32$/m;
const HCLOUD_TOKEN_SECRET = /HCLOUD_TOKEN: \$\{\{ secrets\.HCLOUD_TOKEN \}\}/;

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** The body of a quoted heredoc `cat > <path> <<'<DELIM>'`. */
const heredoc = (script: string, delimiter: string): string => {
	const start = script.indexOf(`<<'${delimiter}'\n`);
	const end = script.indexOf(`\n${delimiter}\n`, start);
	expect(start).toBeGreaterThan(-1);
	return script.slice(start + delimiter.length + 5, end + 1);
};

const readLines = (path: string): string[] | null =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => line.length > 0)
		: null;

describe("H1: SNAT of game egress to the Floating IP (cloud-init)", () => {
	test("the egress env carries the Floating IP exactly with a Static IP", () => {
		const withIp = gameServerUserData({
			floatingIpv4: FLOATING_IPV4,
			image: javaImage,
		});
		expect(heredoc(withIp, "EGRESSENV")).toBe(
			`ALCHEMY_ALLOW_SMTP=0\n${SNAT_ENV_KEY}=${FLOATING_IPV4}\n`
		);
		expect(withIp).toContain(`cat > ${EGRESS_ENV_PATH} <<'EGRESSENV'`);
		expect(withIp).toContain(`EnvironmentFile=-${EGRESS_ENV_PATH}`);
		const without = gameServerUserData({ image: javaImage });
		expect(heredoc(without, "EGRESSENV")).toBe("ALCHEMY_ALLOW_SMTP=0\n");
		expect(egressEnv({ allowSmtp: true })).toEqual({ ALCHEMY_ALLOW_SMTP: "1" });
		expect(() => egressEnv({ snatIpv4: "203.0.113.7; reboot" })).toThrow(
			"Invalid SNAT IPv4"
		);
	});

	test("the egress script installs the nat chain ahead of Docker's MASQUERADE", () => {
		const script = egressScript();
		expect(GAME_DOCKER_SUBNET).toBe(GAME_NETWORK_SUBNET);
		expect(script).toContain(`SNAT_IPV4="\${${SNAT_ENV_KEY}:-}"`);
		expect(script).toContain(
			`-A ${SNAT_CHAIN} -s ${GAME_NETWORK_SUBNET} ! -d ${GAME_NETWORK_SUBNET} -j SNAT --to-source $ip`
		);
		expect(script).toContain(
			`iptables -w -t nat -I POSTROUTING 1 -j ${SNAT_CHAIN}`
		);
		// Rebuilt atomically like the filter chains, never flushed with -F.
		expect(script).toContain(`*nat\n:${SNAT_CHAIN} - [0:0]`);
		expect(script).not.toContain(" -F ");
		// SNAT is applied after the filter rules and never changes the exit status.
		expect(script.indexOf('apply_snat "$SNAT_IPV4"')).toBeGreaterThan(
			script.indexOf("apply iptables 169.254.0.0/16")
		);
	});

	interface EgressRun {
		readonly addresses?: readonly string[];
		readonly chain?: readonly string[] | null;
		readonly natRestoreFails?: boolean;
		readonly postrouting?: readonly string[];
		readonly snat?: string;
	}

	/**
	 * Runs the real egress script with fake docker, ip, iptables and
	 * iptables-restore that keep the nat POSTROUTING chain and the SNAT
	 * chain in files.
	 */
	const runEgress = (options: EgressRun) => {
		const dir = tempDir("alchemy-snat-");
		const bin = join(dir, "bin");
		const state = join(dir, "state");
		mkdirSync(bin);
		mkdirSync(state);
		const postrouting = join(state, "postrouting");
		const chain = join(state, "snat-chain");
		writeFileSync(
			postrouting,
			(options.postrouting ?? [DOCKER_MASQUERADE])
				.map((line) => `${line}\n`)
				.join("")
		);
		if (options.chain) {
			writeFileSync(chain, options.chain.map((line) => `${line}\n`).join(""));
		}
		const stub = (name: string, body: string) => {
			writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, {
				mode: 0o755,
			});
		};
		stub(
			"docker",
			`case "$1 $2" in
  "network inspect") case "$*" in *Options*) echo alchemy0 ;; esac ;;
esac
exit 0`
		);
		stub(
			"ip",
			`if [ "$*" = "-4 -o addr show" ]; then
  for a in ${(options.addresses ?? []).join(" ")}; do
    echo "2: eth0    inet $a/32 scope global eth0\\       valid_lft forever preferred_lft forever"
  done
fi
exit 0`
		);
		stub(
			"iptables",
			`PR="${postrouting}"; CHAIN="${chain}"
case "$*" in
  "-w -t nat -S POSTROUTING") echo "-P POSTROUTING ACCEPT"; cat "$PR"; exit 0 ;;
  "-w -t nat -D POSTROUTING -j ${SNAT_CHAIN}")
    grep -qxF -- "${SNAT_JUMP}" "$PR" || exit 1
    awk -v j="${SNAT_JUMP}" '$0 == j && !done { done = 1; next } { print }' "$PR" > "$PR.tmp"
    mv "$PR.tmp" "$PR"; exit 0 ;;
  "-w -t nat -I POSTROUTING 1 -j ${SNAT_CHAIN}")
    { echo "${SNAT_JUMP}"; cat "$PR"; } > "$PR.tmp"; mv "$PR.tmp" "$PR"; exit 0 ;;
  "-w -t nat -nL ${SNAT_CHAIN}") [ -f "$CHAIN" ]; exit $? ;;
  "-w -t nat -X ${SNAT_CHAIN}") [ -s "$CHAIN" ] && exit 1; rm -f "$CHAIN"; exit 0 ;;
esac
exit 0`
		);
		stub(
			"iptables-restore",
			`input="$(cat)"
case "$input" in
  "*nat"*)
    ${options.natRestoreFails ? "exit 1" : ""}
    printf '%s\\n' "$input" | grep -- "^-A ${SNAT_CHAIN} " > "${chain}" || true
    ;;
esac
exit 0`
		);
		stub("ip6tables", "exit 0");
		stub("ip6tables-restore", "cat > /dev/null; exit 0");
		const script = join(dir, "alchemy-egress");
		writeFileSync(script, egressScript(), { mode: 0o755 });
		const result = spawnSync(["bash", script], {
			env: {
				ALCHEMY_ALLOW_SMTP: "0",
				...(options.snat === undefined ? {} : { [SNAT_ENV_KEY]: options.snat }),
				PATH: `${bin}:/usr/bin:/bin`,
			},
			stdout: "pipe",
		});
		return {
			chain: readLines(chain),
			exitCode: result.exitCode,
			output: result.stdout.toString(),
			postrouting: readLines(postrouting) ?? [],
			rerun: () =>
				spawnSync(["bash", script], {
					env: {
						ALCHEMY_ALLOW_SMTP: "0",
						...(options.snat === undefined
							? {}
							: { [SNAT_ENV_KEY]: options.snat }),
						PATH: `${bin}:/usr/bin:/bin`,
					},
				}).exitCode,
			state: { chain, postrouting },
		};
	};

	test("with the key: one SNAT rule, jumped first, idempotent across runs", () => {
		const run = runEgress({ addresses: [FLOATING_IPV4], snat: FLOATING_IPV4 });
		expect(run.exitCode).toBe(0);
		expect(run.chain).toEqual([SNAT_RULE]);
		expect(run.postrouting).toEqual([SNAT_JUMP, DOCKER_MASQUERADE]);
		expect(run.output).toContain(`snat: to ${FLOATING_IPV4}`);
		expect(run.rerun()).toBe(0);
		expect(readLines(run.state.postrouting)).toEqual([
			SNAT_JUMP,
			DOCKER_MASQUERADE,
		]);
		expect(readLines(run.state.chain)).toEqual([SNAT_RULE]);
	});

	test("a jump behind MASQUERADE (or duplicated) moves back to the top", () => {
		const run = runEgress({
			addresses: [FLOATING_IPV4],
			chain: [SNAT_RULE],
			postrouting: [DOCKER_MASQUERADE, SNAT_JUMP, SNAT_JUMP],
			snat: FLOATING_IPV4,
		});
		expect(run.exitCode).toBe(0);
		expect(run.postrouting).toEqual([SNAT_JUMP, DOCKER_MASQUERADE]);
	});

	test("without the key the chain and its jump are removed", () => {
		const run = runEgress({
			chain: [SNAT_RULE],
			postrouting: [SNAT_JUMP, DOCKER_MASQUERADE],
		});
		expect(run.exitCode).toBe(0);
		expect(run.chain).toBeNull();
		expect(run.postrouting).toEqual([DOCKER_MASQUERADE]);
		expect(run.output).toContain("snat: off");
	});

	test("a Floating IP that is not on the interface leaves SNAT off without failing the unit", () => {
		const run = runEgress({
			addresses: ["198.51.100.2"],
			chain: [SNAT_RULE],
			postrouting: [SNAT_JUMP, DOCKER_MASQUERADE],
			snat: FLOATING_IPV4,
		});
		// The agent launcher only needs the filter policy; SNAT shows up as
		// "missing" in the agent's report instead.
		expect(run.exitCode).toBe(0);
		expect(run.chain).toBeNull();
		expect(run.postrouting).toEqual([DOCKER_MASQUERADE]);
		expect(run.output).toContain("is not on any interface");
		expect(run.output).toContain("snat: failed");
	});

	test("an invalid key or a failing nat restore never installs a jump", () => {
		const invalid = runEgress({
			addresses: [FLOATING_IPV4],
			snat: "203.0.113.7 -j ACCEPT",
		});
		expect(invalid.exitCode).toBe(0);
		expect(invalid.postrouting).toEqual([DOCKER_MASQUERADE]);
		expect(invalid.output).toContain("is not an IPv4 address");
		const failed = runEgress({
			addresses: [FLOATING_IPV4],
			natRestoreFails: true,
			snat: FLOATING_IPV4,
		});
		expect(failed.exitCode).toBe(0);
		expect(failed.postrouting).toEqual([DOCKER_MASQUERADE]);
		expect(failed.output).toContain("snat: failed");
	});
});

describe("M2: Floating IP without a network blip", () => {
	const script = gameServerUserData({
		floatingIpv4: FLOATING_IPV4,
		image: javaImage,
	});

	test("ip addr replace first, then netplan generate; never netplan apply", () => {
		const replace = script.indexOf(
			`ip addr replace "\${FLOATING_IPV4}/32" dev "$IFACE"`
		);
		const generate = script.indexOf("netplan generate");
		expect(replace).toBeGreaterThan(-1);
		expect(generate).toBeGreaterThan(replace);
		expect(script).not.toContain("netplan apply");
		expect(script).not.toContain("ip addr add");
		// The fallback logging stays.
		expect(script).toContain("could not add the floating IP");
		expect(script).toContain("netplan generate failed");
	});

	test("the netplan file uses networkd and is written before docker and egress", () => {
		const netplan = script.slice(
			script.indexOf(`cat > ${FLOATING_IP_NETPLAN_PATH} <<NETPLAN\n`),
			script.indexOf("\nNETPLAN\n")
		);
		expect(netplan).toContain("  renderer: networkd\n");
		expect(netplan).toMatch(NETPLAN_ADDRESS);
		expect(script).toContain(`chmod 600 ${FLOATING_IP_NETPLAN_PATH}`);
		expect(script.indexOf("netplan generate")).toBeLessThan(
			script.indexOf("systemctl start alchemy-egress.service")
		);
		const without = gameServerUserData({ image: javaImage });
		expect(without).not.toContain("netplan");
		expect(without).not.toContain("FLOATING_IPV4");
	});
});

describe("OBS: observability env passthrough (v6)", () => {
	const platformEnv = {
		BETTER_AUTH_SECRET: "s".repeat(32),
		DATABASE_URL: "mongodb://localhost/test",
		HCLOUD_TOKEN: "h",
		PLATFORM_DOMAIN: "example.com",
		PLATFORM_REPO_URL: "https://github.com/example/repo.git",
	};
	const hosts = { apiHost: "api.example.com", appHost: "app.example.com" };
	const observabilityEnv = {
		AXIOM_DATASET: "alchemy",
		AXIOM_TOKEN: "xaat-1",
		LOG_DRAIN: "otlp,axiom,sentry",
		METRICS_TOKEN: "m".repeat(40),
		OPS_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/x",
		OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com",
		OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer x",
		OTEL_SERVICE_NAME: "alchemy-api",
		SENTRY_DSN: "https://k@o1.ingest.sentry.io/1",
		SENTRY_ENVIRONMENT: "production",
		SENTRY_RELEASE: "abc123",
		WAKER_LOCATIONS: "nbg1",
	};

	test("the passthrough list is exactly the plan's set (from the shared contract)", () => {
		expect([...OBSERVABILITY_PASSTHROUGH].sort()).toEqual(
			[
				"AXIOM_DATASET",
				"AXIOM_TOKEN",
				"LOG_DRAIN",
				"METRICS_TOKEN",
				"OPS_ALERT_WEBHOOK_URL",
				"OTEL_EXPORTER_OTLP_ENDPOINT",
				"OTEL_EXPORTER_OTLP_HEADERS",
				"OTEL_SERVICE_NAME",
				"SENTRY_DSN",
				"SENTRY_ENVIRONMENT",
				"SENTRY_RELEASE",
			].sort()
		);
		for (const names of [
			...Object.values(LOG_DRAIN_REQUIRED_ENV),
			...Object.values(LOG_DRAIN_OPTIONAL_ENV),
		]) {
			for (const name of names) {
				expect(OBSERVABILITY_PASSTHROUGH).toContain(name);
			}
		}
	});

	test("every observability variable reaches the API when set", () => {
		const apiEnv = collectApiEnv(
			{ ...platformEnv, ...observabilityEnv },
			hosts
		);
		for (const [key, value] of Object.entries(observabilityEnv)) {
			expect(apiEnv[key]).toBe(value);
		}
		const bare = collectApiEnv(platformEnv, hosts);
		for (const key of Object.keys(observabilityEnv)) {
			expect(bare[key]).toBeUndefined();
		}
	});

	test("an unknown drain or a drain without its variables fails the plan", () => {
		expect(() =>
			collectApiEnv({ ...platformEnv, LOG_DRAIN: "datadog" }, hosts)
		).toThrow('unknown drain "datadog"');
		expect(() =>
			collectApiEnv({ ...platformEnv, LOG_DRAIN: "axiom" }, hosts)
		).toThrow("the axiom drain needs AXIOM_TOKEN");
		expect(() =>
			collectApiEnv(
				{ ...platformEnv, PLATFORM_API_ENV_LOG_DRAIN: "sentry" },
				hosts
			)
		).toThrow("the sentry drain needs SENTRY_DSN");
		expect(
			collectApiEnv({ ...platformEnv, LOG_DRAIN: "none" }, hosts).LOG_DRAIN
		).toBe("none");
	});

	test("WAKER_LOCATIONS is derived from the deployed wakers; an explicit value wins", () => {
		const wakers = {
			PLATFORM_WAKER_LOCATIONS: "eu-central:2",
			WAKER_TOKEN: "w".repeat(40),
		};
		const derived = readPlatformInputs({ ...platformEnv, ...wakers });
		expect(derived.apiEnv[WAKER_LOCATIONS_ENV]).toBe(
			derived.wakers.nodes.map((node) => node.location).join(",")
		);
		expect(String(derived.apiEnv[WAKER_LOCATIONS_ENV]).split(",")).toHaveLength(
			2
		);
		// The same list whether Platform or CustomerBase deploys the wakers.
		const separate = readPlatformInputs({
			...platformEnv,
			...wakers,
			PROVISIONER_HCLOUD_TOKEN: "customer",
		});
		expect(separate.wakersHere).toBe(false);
		expect(separate.apiEnv[WAKER_LOCATIONS_ENV]).toBe(
			derived.apiEnv[WAKER_LOCATIONS_ENV]
		);
		expect(
			readPlatformInputs(platformEnv).apiEnv[WAKER_LOCATIONS_ENV]
		).toBeUndefined();
		expect(
			readPlatformInputs({ ...platformEnv, ...wakers, WAKER_LOCATIONS: "fsn1" })
				.apiEnv[WAKER_LOCATIONS_ENV]
		).toBe("fsn1");
		expect(
			wakerLocationsEnv(
				{},
				{
					nodes: [{ location: "hel1", serverType: "cx23" }],
					token: "w".repeat(40),
				}
			)
		).toEqual({ [WAKER_LOCATIONS_ENV]: "hel1" });
	});

	test("missing observability wiring warns at plan time", () => {
		const nothing = observabilityWarnings({});
		expect(nothing.some((w) => w.includes("LOG_DRAIN is not set"))).toBe(true);
		expect(nothing.some((w) => w.includes("METRICS_TOKEN is not set"))).toBe(
			true
		);
		expect(nothing.some((w) => w.includes("OPS_ALERT_WEBHOOK_URL"))).toBe(true);
		expect(
			observabilityWarnings({ ...observabilityEnv, METRICS_TOKEN: "short" })
		).toEqual([
			"METRICS_TOKEN is shorter than 32 characters: use a long random bearer (openssl rand -hex 32).",
		]);
		expect(observabilityWarnings(observabilityEnv)).toEqual([]);
		expect(
			observabilityWarnings({
				...observabilityEnv,
				ADMIN_EMAILS: "ops@example.com",
				OPS_ALERT_WEBHOOK_URL: "",
			})
		).toEqual([]);
		expect(
			readPlatformInputs(platformEnv).warnings.some((w) =>
				w.includes("LOG_DRAIN")
			)
		).toBe(true);
	});

	test("the Platform workflow forwards every observability variable", () => {
		const workflow = readFileSync(
			join(repoRoot, ".github/workflows/platform.yml"),
			"utf8"
		);
		const deploy = workflow.slice(workflow.indexOf("  deploy:"));
		for (const name of [...OBSERVABILITY_PASSTHROUGH, WAKER_LOCATIONS_ENV]) {
			expect(deploy).toContain(`      ${name}: \${{`);
		}
		// Secrets never come from repository variables.
		for (const secret of [
			"AXIOM_TOKEN",
			"METRICS_TOKEN",
			"OPS_ALERT_WEBHOOK_URL",
			"OTEL_EXPORTER_OTLP_HEADERS",
			"SENTRY_DSN",
		]) {
			expect(deploy).toContain(`      ${secret}: \${{ secrets.${secret} }}`);
		}
	});
});

describe("OBS-2: /internal/metrics behind a bearer in Caddy", () => {
	const caddyfile = renderCaddyfile({
		apiHost: "api.example.com",
		appHost: "app.example.com",
	});
	const apiBlock = caddyfile.slice(caddyfile.indexOf("api.example.com {"));

	test("the matcher answers 404 itself unless a bearer is present", () => {
		expect(CADDY_METRICS_PATH).toBe(METRICS_PATH);
		expect(apiBlock).toContain(
			`\t@metricsWithoutBearer {\n\t\tpath ${METRICS_PATH} ${METRICS_PATH}/*\n\t\tnot header Authorization "Bearer *"\n\t}\n\trespond @metricsWithoutBearer 404\n`
		);
		// The rejection comes before the proxy, which still forwards the rest
		// of /internal (the wakers' API) unchanged.
		expect(apiBlock.indexOf("respond @metricsWithoutBearer 404")).toBeLessThan(
			apiBlock.indexOf(`reverse_proxy 127.0.0.1:${API_PORT}`)
		);
		// Only the API host gets it.
		const appBlock = caddyfile.slice(0, caddyfile.indexOf("api.example.com {"));
		expect(appBlock).not.toContain("metrics");
	});

	test("the API block keeps streaming and the docs host stays last", () => {
		expect(apiBlock).toContain("\t\tflush_interval -1\n");
		const withDocs = renderCaddyfile({
			apiHost: "api.example.com",
			appHost: "app.example.com",
			docsHost: "docs.example.com",
		});
		expect(withDocs.startsWith(caddyfile)).toBe(true);
	});
});

describe("CI-2/CI-3: owned workflows", () => {
	const read = (file: string) =>
		readFileSync(join(repoRoot, ".github/workflows", file), "utf8");
	/** Node 24 majors (each action.yml declares `using: node24`, verified 2026-10-25). */
	const allowed: Record<string, string> = {
		"actions/cache": "v6",
		"actions/checkout": "v7",
		"actions/setup-node": "v7",
		"actions/upload-artifact": "v7",
		"oven-sh/setup-bun": "v2",
		"peter-evans/create-pull-request": "v8",
	};

	test("every job runs on ubuntu-24.04 and every action is on its Node 24 major", () => {
		for (const file of WORKFLOWS) {
			const workflow = read(file);
			const runners = [...workflow.matchAll(RUNS_ON)].map((match) => match[1]);
			expect(runners.length).toBeGreaterThan(0);
			for (const runner of runners) {
				expect(`${file}: ${runner}`).toBe(`${file}: ubuntu-24.04`);
			}
			const uses = [...workflow.matchAll(USES)];
			expect(uses.length).toBeGreaterThan(0);
			for (const [, action, version] of uses) {
				expect(`${file}: ${action}@${version}`).toBe(
					`${file}: ${action}@${allowed[action ?? ""] ?? "unexpected"}`
				);
			}
		}
	});

	test("platform-scheduled: daily preflight, weekly unit economics, ops-alert issues", () => {
		const workflow = read("platform-scheduled.yml");
		const crons = [...workflow.matchAll(CRON)].map((match) => match[1]);
		expect(crons).toEqual(["37 4 * * *", "41 4 * * 1"]);
		expect(workflow).toContain("workflow_dispatch:");
		const preflight = workflow.slice(
			workflow.indexOf("  hetzner-preflight:"),
			workflow.indexOf("  check-unit-economics:")
		);
		const economics = workflow.slice(
			workflow.indexOf("  check-unit-economics:")
		);
		expect(preflight).toContain("github.event.schedule == '37 4 * * *'");
		expect(preflight).toContain("bun scripts/hetzner-preflight.ts");
		expect(economics).toContain("github.event.schedule == '41 4 * * 1'");
		expect(economics).toContain("bun scripts/check-unit-economics.ts");
		expect(economics).not.toContain("--snapshot");
		for (const job of [preflight, economics]) {
			expect(job).toContain("environment: platform");
			expect(job).toMatch(HCLOUD_TOKEN_SECRET);
			expect(job).toContain("issues: write");
			expect(job).toContain(
				'bash scripts/ops-alert-issue.sh "$CHECK" "$EXIT_CODE" check.log'
			);
			// The issue step runs on failure too, then the job fails.
			expect(job).toContain("if: always()");
			expect(job).toContain("if: steps.check.outputs.exit_code != '0'");
		}
		expect(workflow).toMatch(READ_ONLY);
		// The workflow-level token stays read-only.
		expect(workflow).toContain("permissions:\n  contents: read\n");
	});
});

describe("OPS-2: security.txt contact reaches the web", () => {
	const hosts = { apiHost: "api.example.com" };

	test("SECURITY_CONTACT_EMAIL and SUPPORT_EMAIL pass through to the web env", () => {
		const web = collectWebEnv(
			{
				SECURITY_CONTACT_EMAIL: "security@example.com",
				SUPPORT_EMAIL: "help@example.com",
			},
			hosts
		);
		expect(web.SECURITY_CONTACT_EMAIL).toBe("security@example.com");
		expect(web.SUPPORT_EMAIL).toBe("help@example.com");
	});

	test("they stay out of the web env when unset", () => {
		const web = collectWebEnv({}, hosts);
		expect(web).not.toHaveProperty("SECURITY_CONTACT_EMAIL");
		expect(web).not.toHaveProperty("SUPPORT_EMAIL");
	});

	test("the platform workflow exports SECURITY_CONTACT_EMAIL", () => {
		const workflow = readFileSync(
			join(repoRoot, ".github/workflows/platform.yml"),
			"utf8"
		);
		const key = "SECURITY_CONTACT_EMAIL";
		expect(workflow).toContain(`      ${key}: \${{ vars.${key} }}`);
	});
});
