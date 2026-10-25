/** Shared TanStack Query keys so dashboard, success page and panel caches line up. */
export const queryKeys = {
	/** `GET /api/account` (v4). */
	account: ["account"] as const,
	/** `GET /api/account/audit` (v6 L8), per server filter. */
	accountAudit: (serverId: string | null) =>
		["account", "audit", serverId ?? "all"] as const,
	/** `GET /api/account/deletion` (v5 H7). */
	accountDeletion: ["account", "deletion"] as const,
	/** `GET /api/account/sessions` (v6 L8). */
	accountSessions: ["account", "sessions"] as const,
	adminFleet: ["admin", "fleet"] as const,
	apiKeys: ["account", "api-keys"] as const,
	catalog: ["catalog"] as const,
	minecraftVersions: (type: string, snapshots: boolean) =>
		["catalog", "minecraft-versions", type, snapshots] as const,
	/** `GET /api/plans/availability` (v5 B3). */
	planAvailability: ["catalog", "availability"] as const,
	publicStatus: (label: string) => ["public-status", label] as const,
	server: (id: string) => ["servers", id] as const,
	servers: ["servers"] as const,
	sftpCredential: ["account", "sftp"] as const,
	subdomain: (label: string) => ["subdomain", label] as const,
};
