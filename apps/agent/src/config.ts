import { resolve } from "node:path";
import { z } from "zod";
import { AGENT_VERSION } from "./version";

const HTTP_URL = /^https?:\/\//i;
const TRAILING_SLASHES = /\/+$/;

const BooleanFlag = z
	.enum(["true", "false", "1", "0"])
	.default("false")
	.transform((value) => value === "true" || value === "1");

const EnvSchema = z
	.object({
		/**
		 * v4 F2, dev/MinIO only: accept plain-http presigned backup URLs to
		 * loopback or private hosts.
		 */
		AGENT_ALLOW_INSECURE_BACKUP_URLS: BooleanFlag,
		AGENT_BACKUP_DIR: z.string().min(1).default("/mnt/gamevol/backups"),
		AGENT_CONTROL_PLANE_URL: z
			.string()
			.url()
			.refine((value) => HTTP_URL.test(value), {
				message: "must be an http(s) URL",
			}),
		AGENT_DATA_DIR: z.string().min(1).default("/mnt/gamevol/data"),
		AGENT_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
		/** Hetzner metadata service base URL; empty string disables the lookup. */
		AGENT_METADATA_URL: z
			.string()
			.default("http://169.254.169.254/hetzner/v1/metadata"),
		AGENT_PROCESS_COMMAND: z.string().optional(),
		/**
		 * v3 H5 production flag: only run images pinned by digest
		 * (`repo@sha256:…`) and never fall back to a cached tag.
		 */
		AGENT_REQUIRE_IMAGE_DIGEST: BooleanFlag,
		AGENT_RUNTIME: z.enum(["docker", "process"]).default("docker"),
		AGENT_SERVER_ID: z.string().min(1),
		/**
		 * v4 F9: directory of the SFTP host key (default: the state dir; the
		 * launcher in service.ts mirrors it to the Volume so the key survives
		 * hibernation and VM replacement).
		 */
		AGENT_SFTP_HOST_KEY_DIR: z.string().min(1).optional(),
		AGENT_STATE_DIR: z.string().min(1).default("/var/lib/alchemy-agent"),
		AGENT_STATS_INTERVAL_MS: z.coerce
			.number()
			.int()
			.min(100)
			.max(600_000)
			.default(5000),
		AGENT_TOKEN: z.string().min(8),
	})
	.refine(
		(env) =>
			env.AGENT_RUNTIME !== "process" ||
			(env.AGENT_PROCESS_COMMAND ?? "").trim().length > 0,
		{
			message: 'AGENT_PROCESS_COMMAND is required when AGENT_RUNTIME="process"',
			path: ["AGENT_PROCESS_COMMAND"],
		}
	);

export interface AgentConfigShape {
	agentVersion: string;
	/** Accept http presigned backup URLs to private hosts (v4 F2, dev only). */
	allowInsecureBackupUrls: boolean;
	/** Absolute directory holding backup archives + metadata sidecars. */
	backupDir: string;
	/** http(s) base URL of the control plane. */
	controlPlaneUrl: string;
	/** Absolute game data root (bind-mounted into the container). */
	dataDir: string;
	logLevel: "debug" | "info" | "warn" | "error";
	/** Hetzner metadata base URL, or null to skip public IP discovery. */
	metadataUrl: string | null;
	/** Shell command for the "process" runtime (null for docker). */
	processCommand: string | null;
	/** Refuse images that are not pinned by digest (v3 H5, production). */
	requireImageDigest: boolean;
	runtime: "docker" | "process";
	serverId: string;
	/** Absolute directory of the SFTP host key (v4 F9). */
	sftpHostKeyDir: string;
	/** Absolute directory for persisted agent state (last config, desired power state). */
	stateDir: string;
	statsIntervalMs: number;
	token: string;
}

/** Parse and validate agent configuration from environment variables. Throws a readable error. */
export function parseAgentConfig(
	env: Record<string, string | undefined>
): AgentConfigShape {
	const cleaned: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (key.startsWith("AGENT_") && value !== undefined && value !== "") {
			cleaned[key] = value;
		}
	}
	if (env.AGENT_METADATA_URL === "") {
		cleaned.AGENT_METADATA_URL = "";
	}
	const parsed = EnvSchema.safeParse(cleaned);
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
			.join("; ");
		throw new Error(`Invalid agent configuration: ${issues}`);
	}
	const e = parsed.data;
	const dataDir = resolve(e.AGENT_DATA_DIR);
	const stateDir = resolve(e.AGENT_STATE_DIR);
	const sftpHostKeyDir = e.AGENT_SFTP_HOST_KEY_DIR
		? resolve(e.AGENT_SFTP_HOST_KEY_DIR)
		: stateDir;
	return {
		agentVersion: AGENT_VERSION,
		allowInsecureBackupUrls: e.AGENT_ALLOW_INSECURE_BACKUP_URLS,
		backupDir: resolve(e.AGENT_BACKUP_DIR),
		controlPlaneUrl: e.AGENT_CONTROL_PLANE_URL.replace(TRAILING_SLASHES, ""),
		dataDir,
		logLevel: e.AGENT_LOG_LEVEL,
		metadataUrl:
			e.AGENT_METADATA_URL === ""
				? null
				: e.AGENT_METADATA_URL.replace(TRAILING_SLASHES, ""),
		processCommand: e.AGENT_PROCESS_COMMAND?.trim() || null,
		requireImageDigest: e.AGENT_REQUIRE_IMAGE_DIGEST,
		runtime: e.AGENT_RUNTIME,
		serverId: e.AGENT_SERVER_ID,
		sftpHostKeyDir,
		stateDir,
		statsIntervalMs: e.AGENT_STATS_INTERVAL_MS,
		token: e.AGENT_TOKEN,
	};
}

/** Build the tunnel WebSocket URL from the control plane base URL. */
export function tunnelUrl(
	controlPlaneUrl: string,
	connectPath: string
): string {
	const url = new URL(controlPlaneUrl);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	const base = url.pathname.replace(TRAILING_SLASHES, "");
	url.pathname = `${base}${connectPath}`;
	url.search = "";
	url.hash = "";
	return url.toString();
}
