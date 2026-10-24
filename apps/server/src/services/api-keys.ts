import type { Auth } from "@alchemy/auth";
import { WsTicket } from "@alchemy/db/models/ws-ticket.model";
import {
	type ApiKeyDto,
	type ApiKeyScope,
	ApiKeyScopeSchema,
	type CreateApiKeyInput,
	CreateApiKeyInputSchema,
	MAX_API_KEYS_PER_USER,
	type UpdateApiKeyInput,
} from "@alchemy/shared/api-keys";

import { ApiHttpError, badRequest, conflict, notFound } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";

const log = createLogger("api-keys");

const DAY_SECONDS = 24 * 60 * 60;
const API_KEY_MODEL = "apikey";

/** A stored key as the plugin returns it (no hash). */
export interface StoredApiKey {
	createdAt: Date | string;
	enabled: boolean | null;
	expiresAt: Date | string | null;
	id: string;
	lastRequest: Date | string | null;
	metadata: unknown;
	name: string | null;
	referenceId: string;
	start: string | null;
}

/** A verified key: owner and parsed scope. */
export interface VerifiedApiKey {
	keyId: string;
	scope: ApiKeyScope;
	userId: string;
}

export type VerifyFailure = "invalid" | "rate_limited";

/** The part of the Better Auth instance (with the apiKey plugin) this service uses. */
export interface ApiKeyAuth {
	$context: Promise<{
		adapter: {
			delete: (args: {
				model: string;
				where: { field: string; value: string }[];
			}) => Promise<void>;
			findMany: (args: {
				model: string;
				where: { field: string; value: string }[];
			}) => Promise<unknown[]>;
		};
	}>;
	api: {
		createApiKey: (args: {
			body: {
				expiresIn?: number | null;
				metadata?: unknown;
				name?: string;
				userId?: string;
			};
		}) => Promise<StoredApiKey & { key: string }>;
		updateApiKey: (args: {
			body: {
				enabled?: boolean;
				keyId: string;
				metadata?: unknown;
				name?: string;
				userId?: string;
			};
		}) => Promise<StoredApiKey>;
		verifyApiKey: (args: { body: { key: string } }) => Promise<{
			error: { code?: string; message?: string } | null;
			key: StoredApiKey | null;
			valid: boolean;
		}>;
	};
}

/** Drop the not-yet-redeemed WebSocket tickets of a key. */
async function revokeTickets(keyId: string): Promise<void> {
	await WsTicket.deleteMany({ keyId }).exec();
}

const iso = (value: Date | string | null | undefined): string | null =>
	value ? new Date(value).toISOString() : null;

/** Metadata comes back parsed or as JSON text depending on the path. */
function parseMetadata(metadata: unknown): unknown {
	if (typeof metadata !== "string") {
		return metadata;
	}
	try {
		return JSON.parse(metadata);
	} catch {
		return null;
	}
}

/** The scope stored on a key, or null when it is missing / malformed (the key is then unusable). */
export function keyScope(
	key: Pick<StoredApiKey, "metadata">
): ApiKeyScope | null {
	const metadata = parseMetadata(key.metadata) as { scope?: unknown } | null;
	const parsed = ApiKeyScopeSchema.safeParse(metadata?.scope);
	return parsed.success ? parsed.data : null;
}

export function toApiKeyDto(key: StoredApiKey): ApiKeyDto | null {
	const scope = keyScope(key);
	if (!scope) {
		return null;
	}
	return {
		createdAt: iso(key.createdAt) ?? new Date(0).toISOString(),
		enabled: key.enabled !== false,
		expiresAt: iso(key.expiresAt),
		id: key.id,
		lastUsedAt: iso(key.lastRequest),
		name: key.name ?? "",
		scope,
		start: key.start ?? null,
	};
}

/**
 * Personal API keys (v4 F3) on top of the Better Auth apiKey plugin:
 * create / update / verify go through the plugin's server-side endpoints
 * (hashing, expiry, per-key rate limit, `lastRequest`), list / delete use
 * its adapter scoped by `referenceId` (the plugin's own list / delete need
 * a session cookie, which API routes may not have).
 */
export class ApiKeyService {
	private readonly getAuth: () => ApiKeyAuth;

	constructor(getAuth: () => ApiKeyAuth) {
		this.getAuth = getAuth;
	}

	/** Build from the app's Better Auth instance. */
	static fromAuth(auth: Auth | (() => Auth)): ApiKeyService {
		return new ApiKeyService(
			() =>
				(typeof auth === "function" ? auth() : auth) as unknown as ApiKeyAuth
		);
	}

	private async adapter() {
		return (await this.getAuth().$context).adapter;
	}

	private async storedKeys(userId: string): Promise<StoredApiKey[]> {
		const adapter = await this.adapter();
		const rows = await adapter.findMany({
			model: API_KEY_MODEL,
			where: [{ field: "referenceId", value: userId }],
		});
		return rows as StoredApiKey[];
	}

	async list(userId: string): Promise<ApiKeyDto[]> {
		const keys = await this.storedKeys(userId);
		return keys
			.map((key) => toApiKeyDto(key))
			.filter((key): key is ApiKeyDto => key !== null)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	async create(
		userId: string,
		raw: CreateApiKeyInput
	): Promise<{ apiKey: ApiKeyDto; key: string }> {
		const input = CreateApiKeyInputSchema.parse(raw);
		const existing = await this.storedKeys(userId);
		if (existing.length >= MAX_API_KEYS_PER_USER) {
			throw conflict(
				`You can have at most ${MAX_API_KEYS_PER_USER} API keys`,
				"api_key_limit"
			);
		}
		const created = await this.getAuth().api.createApiKey({
			body: {
				expiresIn: input.expiresInDays
					? input.expiresInDays * DAY_SECONDS
					: null,
				metadata: { scope: input.scope },
				name: input.name,
				userId,
			},
		});
		const apiKey = toApiKeyDto({
			...created,
			metadata: { scope: input.scope },
		});
		if (!apiKey) {
			throw new ApiHttpError(500, "internal", "The key could not be created");
		}
		return { apiKey, key: created.key };
	}

	private async owned(userId: string, keyId: string): Promise<StoredApiKey> {
		const key = (await this.storedKeys(userId)).find((k) => k.id === keyId);
		if (!key) {
			throw notFound("API key not found");
		}
		return key;
	}

	async update(
		userId: string,
		keyId: string,
		input: UpdateApiKeyInput
	): Promise<ApiKeyDto> {
		const current = await this.owned(userId, keyId);
		const scope = input.scope
			? ApiKeyScopeSchema.parse(input.scope)
			: keyScope(current);
		if (!scope) {
			throw badRequest("This key has no valid scope; set one");
		}
		const updated = await this.getAuth().api.updateApiKey({
			body: {
				keyId,
				userId,
				...(input.enabled === undefined ? {} : { enabled: input.enabled }),
				...(input.name === undefined ? {} : { name: input.name }),
				...(input.scope ? { metadata: { scope } } : {}),
			},
		});
		const dto = toApiKeyDto({ ...updated, metadata: { scope } });
		if (!dto) {
			throw new ApiHttpError(500, "internal", "The key could not be updated");
		}
		// Tickets carry a scope snapshot: a disabled or rescoped key's
		// outstanding tickets must not open sockets with the old scope.
		if (input.enabled === false || input.scope) {
			await revokeTickets(keyId);
		}
		return dto;
	}

	async remove(userId: string, keyId: string): Promise<void> {
		await this.owned(userId, keyId);
		const adapter = await this.adapter();
		await adapter.delete({
			model: API_KEY_MODEL,
			where: [{ field: "id", value: keyId }],
		});
		await revokeTickets(keyId);
	}

	/**
	 * The key's scope as stored right now, or null when the key is gone,
	 * disabled, expired or has no valid scope. Long-lived connections (the
	 * panel socket) re-check with this so a revoked key stops working.
	 */
	async currentScope(
		userId: string,
		keyId: string,
		now = new Date()
	): Promise<ApiKeyScope | null> {
		const key = (await this.storedKeys(userId)).find((k) => k.id === keyId);
		if (!key || key.enabled === false) {
			return null;
		}
		if (key.expiresAt && new Date(key.expiresAt).getTime() <= now.getTime()) {
			return null;
		}
		return keyScope(key);
	}

	/** Verify a presented key: the owner and scope, or why it was refused. */
	async verify(
		key: string
	): Promise<
		{ ok: true; key: VerifiedApiKey } | { ok: false; reason: VerifyFailure }
	> {
		let result: Awaited<ReturnType<ApiKeyAuth["api"]["verifyApiKey"]>>;
		try {
			result = await this.getAuth().api.verifyApiKey({ body: { key } });
		} catch (error) {
			log.warn("api key verification failed", { error: errorMessage(error) });
			return { ok: false, reason: "invalid" };
		}
		if (!(result.valid && result.key)) {
			return {
				ok: false,
				reason:
					result.error?.code === "RATE_LIMITED" ? "rate_limited" : "invalid",
			};
		}
		const scope = keyScope(result.key);
		if (!scope) {
			return { ok: false, reason: "invalid" };
		}
		return {
			key: { keyId: result.key.id, scope, userId: result.key.referenceId },
			ok: true,
		};
	}
}
