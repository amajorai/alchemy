/**
 * v7 M14: every environment variable the infra stacks (Platform,
 * CustomerBase, GameServer) and the platform supervisor read from their
 * deploy environment, for scripts/check-env-docs.ts. `GS_*` stack inputs
 * that the provisioner sets per server are included: operators can set
 * most of them platform-wide (see `buildGameServerCommand`).
 *
 * Keep it in sync with `process.env` / `env.X` reads under src/ (the
 * v7 env-keys test greps for unknown names).
 */
import { INFRA_HOST_KEYS_ENV } from "@alchemy/shared/fleet";

/** Exact variable names. */
export const INFRA_ENV_KEYS: readonly string[] = [
	// State store (./state.ts) and the bundle cache (./bundle-hash.ts).
	"ALCHEMY_STATE",
	"ALCHEMY_STATE_URL",
	"ALCHEMY_BUNDLE_CACHE",
	"AGENT_BUILD_ID",
	"HCLOUD_TOKEN",
	"PROVISIONER_HCLOUD_TOKEN",
	"PLATFORM_HCLOUD_TOKEN",
	// v7 L5: pinned SSH host keys for the platform and waker VMs.
	INFRA_HOST_KEYS_ENV,
	// Platform stack (./platform.ts, ./platform-backup.ts, ./wakers.ts).
	"PLATFORM_DOMAIN",
	"PLATFORM_APP_HOST",
	"PLATFORM_API_HOST",
	"PLATFORM_DOCS_HOST",
	"PLATFORM_ACME_EMAIL",
	"PLATFORM_DNS_ZONE",
	"PLATFORM_DNS_ZONE_ID",
	"PLATFORM_LOCATION",
	"PLATFORM_SERVER_TYPE",
	"PLATFORM_STATE_VOLUME_GB",
	"PLATFORM_DESTROY_STATE",
	"PLATFORM_REPO_URL",
	"PLATFORM_REPO_REF",
	"PLATFORM_GIT_TOKEN",
	"PLATFORM_RELEASE",
	"PLATFORM_SSH_KEYS",
	"PLATFORM_SSH_ALLOWED_CIDRS",
	"PLATFORM_WAKER_LOCATIONS",
	"PLATFORM_WAKER_SERVER_TYPE",
	"PLATFORM_BACKUP_PASSWORD",
	"MONGO_HAS_PITR",
	"GITHUB_SHA",
	// Web build input; the API's TURNSTILE_SITE_KEY falls back to it.
	"NEXT_PUBLIC_TURNSTILE_SITE_KEY",
	// Platform supervisor unit env (./platform-supervisor.ts).
	"PLATFORM_API_COMMAND",
	"PLATFORM_API_DIR",
	"PLATFORM_API_ENV_B64",
	"PLATFORM_BACKUP_ENV_B64",
	"PLATFORM_DOCS_PORT",
	"PLATFORM_STOP_TIMEOUT_SEC",
	// CustomerBase stack (./customer-base.ts).
	"CUSTOMER_BASE_DELETE_FIREWALLS",
	"GS_GAME_FIREWALL_IDS",
	// GameServer stack inputs (`GameServerStackEnvSchema` + ./game-server.ts).
	"GS_AGENT_TOKEN",
	"GS_ALLOW_SMTP",
	"GS_CONTROL_PLANE_URL",
	"GS_DNS_ZONE",
	"GS_DNS_ZONE_ID",
	"GS_EXTRA_PORTS",
	"GS_FIREWALL_ID",
	"GS_GAME_ID",
	"GS_HOSTNAME_LABEL",
	"GS_HOST_KEYS",
	"GS_IMAGE",
	"GS_LOCATION",
	"GS_NETWORK_ONLY",
	"GS_PLAN_ID",
	"GS_RETAIN_VOLUME",
	"GS_RUNNING",
	"GS_SERVER_ID",
	"GS_SERVER_TYPE",
	"GS_SFTP_ENABLED",
	"GS_SLUG",
	"GS_SSH_ALLOWED_CIDRS",
	"GS_SSH_KEYS",
	"GS_STABLE_IP",
	"GS_USERNS_REMAP",
	"GS_VOLUME_GB",
	"GS_WAKER_SERVER_ID",
];

/** Variable families read by prefix (`PLATFORM_API_ENV_<NAME>` etc.). */
export const INFRA_ENV_PREFIXES: readonly string[] = [
	"PLATFORM_API_ENV_",
	"PLATFORM_BACKUP_S3_",
];
