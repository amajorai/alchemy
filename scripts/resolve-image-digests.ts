/**
 * Pin every catalog game image to the digest its tag currently points at
 * (v3 H5). Reads `imageTag` of each game in packages/shared/src/games.ts,
 * asks the image's registry (Docker Registry HTTP API v2, anonymous pull
 * token) for the tag's manifest digest and rewrites that game's `image` to
 * `pinImageDigest(imageTag, digest)` (`repo@sha256:…`).
 *
 *   bun scripts/resolve-image-digests.ts            # rewrite games.ts in place
 *   bun scripts/resolve-image-digests.ts --check    # exit 1 when a digest is stale (no write)
 *   bun scripts/resolve-image-digests.ts --list     # print the pinned images (one per line)
 *
 * The weekly `.github/workflows/image-digests.yml` job runs it, smoke-tests
 * the pulled images and opens a PR with the bump. The digest is the
 * multi-arch index (manifest list) digest, so `docker pull` still selects
 * the VM's platform; the script verifies the index offers linux/amd64.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { spawnSync } from "bun";

import type { GameDefinition } from "../packages/shared/src/games";
import { GAME_LIST, pinImageDigest } from "../packages/shared/src/games";

export const GAMES_FILE = join(
	import.meta.dir,
	"..",
	"packages",
	"shared",
	"src",
	"games.ts"
);
const DOCKER_HUB = "registry-1.docker.io";
const REQUIRED_PLATFORM = { architecture: "amd64", os: "linux" } as const;
const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const AUTH_PARAM = /(\w+)="([^"]*)"/g;
const REGISTRY_HOST = /[.:]|^localhost$/;
const REQUEST_TIMEOUT_MS = 30_000;
const HTTP_UNAUTHORIZED = 401;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

export interface ImageReference {
	/** Registry host (`registry-1.docker.io` for Docker Hub). */
	readonly registry: string;
	/** Repository path (`library/` added for official Docker Hub images). */
	readonly repository: string;
	readonly tag: string;
}

/** Split a tag reference (`[registry/]repo[:tag]`) into its parts. */
export function parseImageReference(reference: string): ImageReference {
	const withoutDigest = reference.split("@")[0] ?? reference;
	const slash = withoutDigest.indexOf("/");
	const first = slash === -1 ? "" : withoutDigest.slice(0, slash);
	const hasRegistry = REGISTRY_HOST.test(first);
	let registry = DOCKER_HUB;
	if (hasRegistry && first !== "docker.io") {
		registry = first;
	}
	const path = hasRegistry ? withoutDigest.slice(slash + 1) : withoutDigest;
	const colon = path.lastIndexOf(":");
	const name = colon === -1 ? path : path.slice(0, colon);
	const tag = colon === -1 ? "latest" : path.slice(colon + 1);
	const repository =
		registry === DOCKER_HUB && !name.includes("/") ? `library/${name}` : name;
	if (!(name && tag)) {
		throw new Error(`Cannot parse image reference "${reference}"`);
	}
	return { registry, repository, tag };
}

/** Parse a `WWW-Authenticate: Bearer realm="…",service="…",scope="…"` challenge. */
export function parseBearerChallenge(
	header: string | null
): { realm: string; scope?: string; service?: string } | null {
	if (!header?.toLowerCase().startsWith("bearer ")) {
		return null;
	}
	const params: Record<string, string> = {};
	for (const match of header.matchAll(AUTH_PARAM)) {
		if (match[1] && match[2] !== undefined) {
			params[match[1].toLowerCase()] = match[2];
		}
	}
	if (!params.realm) {
		return null;
	}
	return { realm: params.realm, scope: params.scope, service: params.service };
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const anonymousToken = async (
	challenge: { realm: string; scope?: string; service?: string },
	fetchImpl: Fetch
): Promise<string> => {
	const url = new URL(challenge.realm);
	if (challenge.service) {
		url.searchParams.set("service", challenge.service);
	}
	if (challenge.scope) {
		url.searchParams.set("scope", challenge.scope);
	}
	const response = await fetchImpl(url.toString(), {
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`token request to ${url.host} answered ${response.status}`);
	}
	const body = (await response.json()) as {
		access_token?: string;
		token?: string;
	};
	const token = body.token ?? body.access_token;
	if (!token) {
		throw new Error(`token response from ${url.host} has no token`);
	}
	return token;
};

interface ManifestIndex {
	manifests?: Array<{ platform?: { architecture?: string; os?: string } }>;
	mediaType?: string;
}

export interface ResolvedDigest {
	readonly digest: string;
	/** Platforms of the index (empty for a single-platform manifest). */
	readonly platforms: string[];
}

/** Digest of `reference`'s manifest (the multi-arch index when there is one). */
export async function resolveDigest(
	reference: string,
	fetchImpl: Fetch = fetch
): Promise<ResolvedDigest> {
	const image = parseImageReference(reference);
	const url = `https://${image.registry}/v2/${image.repository}/manifests/${image.tag}`;
	const request = (token?: string) =>
		fetchImpl(url, {
			headers: {
				accept: MANIFEST_ACCEPT,
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	let response = await request();
	if (response.status === HTTP_UNAUTHORIZED) {
		const challenge = parseBearerChallenge(
			response.headers.get("www-authenticate")
		);
		if (!challenge) {
			throw new Error(`${reference}: registry requires unsupported auth`);
		}
		response = await request(await anonymousToken(challenge, fetchImpl));
	}
	if (!response.ok) {
		throw new Error(
			`${reference}: manifest request answered ${response.status}`
		);
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	const body = new TextDecoder().decode(bytes);
	const header = response.headers.get("docker-content-digest");
	const computed = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	const digest = header ?? computed;
	if (!DIGEST.test(digest)) {
		throw new Error(`${reference}: unexpected digest "${digest}"`);
	}
	if (header && header !== computed) {
		throw new Error(
			`${reference}: Docker-Content-Digest ${header} does not match the manifest body (${computed})`
		);
	}
	const manifest = JSON.parse(body) as ManifestIndex;
	const platforms = (manifest.manifests ?? [])
		.map((entry) => `${entry.platform?.os}/${entry.platform?.architecture}`)
		.filter((platform) => !platform.includes("unknown"));
	if (
		manifest.manifests &&
		!platforms.includes(
			`${REQUIRED_PLATFORM.os}/${REQUIRED_PLATFORM.architecture}`
		)
	) {
		throw new Error(
			`${reference}: the index has no ${REQUIRED_PLATFORM.os}/${REQUIRED_PLATFORM.architecture} image (${platforms.join(", ")})`
		);
	}
	return { digest, platforms };
}

const escapeRegex = (value: string): string =>
	value.replace(REGEX_SPECIAL, "\\$&");

/**
 * Rewrite the `image` that directly precedes `imageTag: "<tag>"` in the
 * games.ts source. Throws unless exactly one game uses that tag.
 */
export function rewriteGameImage(
	source: string,
	imageTag: string,
	image: string
): string {
	const pattern = new RegExp(
		`(\\bimage:\\s*)"[^"]*"(,\\s*imageTag: "${escapeRegex(imageTag)}")`,
		"g"
	);
	const matches = source.match(pattern)?.length ?? 0;
	if (matches !== 1) {
		throw new Error(
			`expected exactly one "image" before imageTag "${imageTag}" in games.ts, found ${matches}`
		);
	}
	return source.replace(pattern, `$1"${image}"$2`);
}

export interface DigestUpdate {
	readonly current: string;
	readonly gameId: string;
	readonly image: string;
	readonly imageTag: string;
}

/** Resolve every game; returns what `image` should be for each. */
export async function planUpdates(
	games: readonly GameDefinition[] = GAME_LIST,
	fetchImpl: Fetch = fetch
): Promise<DigestUpdate[]> {
	const updates: DigestUpdate[] = [];
	for (const game of games) {
		// biome-ignore lint/performance/noAwaitInLoops: registries rate-limit anonymous pulls; one at a time
		const { digest } = await resolveDigest(game.imageTag, fetchImpl);
		updates.push({
			current: game.image,
			gameId: game.id,
			image: pinImageDigest(game.imageTag, digest),
			imageTag: game.imageTag,
		});
	}
	return updates;
}

/** Apply updates to the games.ts source. */
export function applyUpdates(
	source: string,
	updates: readonly DigestUpdate[]
): string {
	let next = source;
	for (const update of updates) {
		next = rewriteGameImage(next, update.imageTag, update.image);
	}
	return next;
}

export async function main(argv: readonly string[]): Promise<number> {
	const mode = argv[0] ?? "--write";
	if (mode === "--list") {
		for (const game of GAME_LIST) {
			console.log(game.image);
		}
		return 0;
	}
	if (mode !== "--write" && mode !== "--check") {
		console.error(
			"Usage: bun scripts/resolve-image-digests.ts [--write | --check | --list]"
		);
		return 2;
	}
	const updates = await planUpdates();
	const changed = updates.filter((update) => update.current !== update.image);
	for (const update of updates) {
		const state = update.current === update.image ? "unchanged" : "updated";
		console.log(
			`${update.gameId}: ${update.imageTag} -> ${update.image} (${state})`
		);
	}
	if (mode === "--check") {
		return changed.length > 0 ? 1 : 0;
	}
	if (changed.length > 0) {
		const source = readFileSync(GAMES_FILE, "utf8");
		writeFileSync(GAMES_FILE, applyUpdates(source, changed));
		// Keep games.ts formatted (long digest references wrap).
		const format = spawnSync(
			["bunx", "biome", "format", "--write", GAMES_FILE],
			{ cwd: join(import.meta.dir, ".."), stderr: "inherit", stdout: "ignore" }
		);
		if (format.exitCode !== 0) {
			console.warn(
				"biome format failed; run `bunx biome format --write` on games.ts"
			);
		}
	}
	console.log(`${changed.length} image digest(s) changed`);
	return 0;
}

if (import.meta.main) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
