/** Shared TanStack Query keys so dashboard, success page and panel caches line up. */
export const queryKeys = {
	catalog: ["catalog"] as const,
	server: (id: string) => ["servers", id] as const,
	servers: ["servers"] as const,
};
