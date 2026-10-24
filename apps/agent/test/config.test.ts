import { describe, expect, test } from "bun:test";
import { parseAgentConfig } from "../src/config";

describe("AGENT_REQUIRE_IMAGE_DIGEST (v3 H5)", () => {
	const env = {
		AGENT_CONTROL_PLANE_URL: "https://api.example.com",
		AGENT_SERVER_ID: "srv_1",
		AGENT_TOKEN: "0123456789abcdef",
	};

	test("defaults to off and accepts true/1", () => {
		expect(parseAgentConfig(env).requireImageDigest).toBe(false);
		expect(
			parseAgentConfig({ ...env, AGENT_REQUIRE_IMAGE_DIGEST: "true" })
				.requireImageDigest
		).toBe(true);
		expect(
			parseAgentConfig({ ...env, AGENT_REQUIRE_IMAGE_DIGEST: "1" })
				.requireImageDigest
		).toBe(true);
		expect(() =>
			parseAgentConfig({ ...env, AGENT_REQUIRE_IMAGE_DIGEST: "yes" })
		).toThrow("AGENT_REQUIRE_IMAGE_DIGEST");
	});
});

describe("v4 agent settings", () => {
	const env = {
		AGENT_CONTROL_PLANE_URL: "https://api.example.com",
		AGENT_SERVER_ID: "srv_1",
		AGENT_STATE_DIR: "/var/lib/alchemy-agent",
		AGENT_TOKEN: "0123456789abcdef",
	};

	test("insecure backup URLs are off unless enabled", () => {
		expect(parseAgentConfig(env).allowInsecureBackupUrls).toBe(false);
		expect(
			parseAgentConfig({ ...env, AGENT_ALLOW_INSECURE_BACKUP_URLS: "1" })
				.allowInsecureBackupUrls
		).toBe(true);
	});

	test("the SFTP host key lives in the state dir unless overridden", () => {
		expect(parseAgentConfig(env).sftpHostKeyDir).toBe("/var/lib/alchemy-agent");
		expect(
			parseAgentConfig({ ...env, AGENT_SFTP_HOST_KEY_DIR: "/srv/keys/" })
				.sftpHostKeyDir
		).toBe("/srv/keys");
	});
});
