/** Shared TanStack Query keys so dashboard, success page and panel caches line up. */
export const queryKeys = {
	/** `GET /api/account` (v4). */
	account: ["account"] as const,
	adminFleet: ["admin", "fleet"] as const,
	apiKeys: ["account", "api-keys"] as const,
	catalog: ["catalog"] as const,
	minecraftVersions: (type: string, snapshots: boolean) =>
		["catalog", "minecraft-versions", type, snapshots] as const,
	publicStatus: (label: string) => ["public-status", label] as const,
	server: (id: string) => ["servers", id] as const,
	servers: ["servers"] as const,
	sftpCredential: ["account", "sftp"] as const,
	subdomain: (label: string) => ["subdomain", label] as const,
};
