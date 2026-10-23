/** Hetzner Cloud metadata service: the numeric id of this VM. */
import { createLogger } from "./log";

const log = createLogger("metadata");

export const METADATA_INSTANCE_ID_URL =
	"http://169.254.169.254/hetzner/v1/metadata/instance-id";
const TIMEOUT_MS = 2000;
const NUMERIC_ID = /^\d{1,12}$/;

let cached: number | null = null;

/** This VM's Hetzner server id, or null when the metadata service is unreachable. */
export async function hetznerServerId(
	url: string = METADATA_INSTANCE_ID_URL
): Promise<number | null> {
	if (cached !== null) {
		return cached;
	}
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok) {
			log.warn(`metadata service answered ${response.status}`);
			return null;
		}
		const text = (await response.text()).trim();
		if (!NUMERIC_ID.test(text)) {
			log.warn("metadata instance-id is not numeric", text.slice(0, 32));
			return null;
		}
		cached = Number(text);
		return cached;
	} catch (error) {
		log.debug("metadata service unreachable", error);
		return null;
	}
}

/** Forget the cached id (tests). */
export function resetMetadataCache(): void {
	cached = null;
}
