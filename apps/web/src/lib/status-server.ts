import {
	type PlatformStatusDto,
	PlatformStatusDtoSchema,
} from "@alchemy/shared/observability";

import { SERVER_URL } from "@/lib/api";
import { STATUS_REVALIDATE_SECONDS } from "@/lib/status";

/**
 * `GET /api/status` from the Next.js server (v6 L12), cached like the API.
 * Null when the API is unreachable, too old (404) or answers garbage.
 */
export async function fetchPlatformStatus(): Promise<PlatformStatusDto | null> {
	try {
		const res = await fetch(`${SERVER_URL}/api/status`, {
			next: { revalidate: STATUS_REVALIDATE_SECONDS },
		});
		if (!res.ok) {
			return null;
		}
		const parsed = PlatformStatusDtoSchema.safeParse(await res.json());
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
