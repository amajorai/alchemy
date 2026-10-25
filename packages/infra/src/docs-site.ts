/**
 * The docs site (apps/fumadocs) on the control VM (v5 B8).
 *
 * `Hetzner.Website.Nextjs` always listens on port 3000, which the web app
 * already uses on the same VM, so this is the same composite (Next.js node
 * build through `Website.Server` + one `Hetzner.Service`) with a
 * configurable port. Caddy terminates TLS for docs.<domain> and proxies to
 * `127.0.0.1:<port>` (./platform-supervisor.ts); the port is not opened on
 * the control Firewall. The serve entry answers `GET /health`, which the
 * Service deploy waits for.
 *
 * Mirrors alchemy@2.0.0-beta.83 `Hetzner/Website/FrameworkSite.ts`
 * (`runFrameworkSite`); re-check it when alchemy is upgraded.
 */
import { AlchemyContext } from "alchemy/AlchemyContext";
import type { Server } from "alchemy/Hetzner/Server";
import { Service } from "alchemy/Hetzner/Service";
import { NEXTJS_NODE_FRAMEWORK_SPECIFIER } from "alchemy/Hetzner/Website/Nextjs";
import { push as pushNamespace } from "alchemy/Namespace";
import {
	type Output,
	all as outputAll,
	map as outputMap,
	mapEffect as outputMapEffect,
} from "alchemy/Output";
import { ProviderModePolicy } from "alchemy/ProviderMode";
import { initialCwd } from "alchemy/Util/Node";
import { packSiteExtraFiles } from "alchemy/Website/packExtraFiles";
import { Server as FrameworkServer } from "alchemy/Website/Server";
import { Effect, FileSystem, Path } from "effect";

/** Local port of the docs unit (the web app has 3000, the API 3001). */
export const DOCS_PORT = 4000;
export const DOCS_ROOT_DIR = "apps/fumadocs";

export interface DocsSiteProps {
	/** Unit environment (Next.js inlines `NEXT_PUBLIC_*` at build time). */
	readonly env: Record<string, string>;
	/** v7 L5: the control VM's pinned SSH host public key (patched `ServiceProps.hostPublicKey`). */
	readonly hostPublicKey?: string;
	readonly port?: number;
	readonly rootDir?: string;
	readonly server: Server;
}

const buildPaths = (build: { distDir: unknown; serverEntry: unknown }) =>
	outputMapEffect(
		([serverEntry, distDir]: [string | undefined, string | undefined]) =>
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const fs = yield* FileSystem.FileSystem;
				if (serverEntry === undefined || distDir === undefined) {
					return yield* Effect.die(
						new Error(
							"The docs build produced no Node serve entry (serverModules[0])"
						)
					);
				}
				const main = path.resolve(initialCwd, serverEntry);
				const exists = yield* fs
					.exists(main)
					.pipe(Effect.orElseSucceed(() => false));
				if (!exists) {
					return yield* Effect.die(
						new Error(`The docs build produced no server entry at ${main}`)
					);
				}
				return { distDir: path.resolve(initialCwd, distDir), main };
			})
	)(
		outputAll(
			build.serverEntry as unknown as Output<string | undefined>,
			build.distDir as unknown as Output<string | undefined>
		) as unknown as Output<[string | undefined, string | undefined]>
	);

const docsSite = Effect.fn("DocsSite")(function* (props: DocsSiteProps) {
	const ctx = yield* AlchemyContext;
	const remoted = yield* ProviderModePolicy;
	const port = props.port ?? DOCS_PORT;

	const build = yield* FrameworkServer("Build", {
		env: props.env,
		framework: NEXTJS_NODE_FRAMEWORK_SPECIFIER,
		root: props.rootDir ?? DOCS_ROOT_DIR,
		target: NEXTJS_NODE_FRAMEWORK_SPECIFIER,
	});
	if (ctx.dev && remoted !== true) {
		return { service: undefined, url: build.url };
	}

	const paths = buildPaths(build);
	const extraFiles = outputMapEffect((out: { distDir: string }) =>
		packSiteExtraFiles(out.distDir, "next").pipe(
			Effect.map((files) =>
				files?.map((file) => ({
					destination: file.dest,
					source: file.source,
				}))
			)
		)
	)(paths);

	const service = yield* Service("Service", {
		build: { install: ["next", "react", "react-dom"] },
		env: { ...props.env, PORT: String(port) },
		extraFiles: extraFiles as unknown as Array<{
			destination: string;
			source: string;
		}>,
		isExternal: true,
		main: outputMap(paths, (out) => out.main) as unknown as string,
		port,
		server: props.server,
		...(props.hostPublicKey === undefined
			? {}
			: { hostPublicKey: props.hostPublicKey }),
	});
	return { service, url: service.url };
});

/** Declare the docs site under its own namespace (`<id>/Build`, `<id>/Service`). */
export const DocsSite = (id: string, props: DocsSiteProps) =>
	docsSite(props).pipe(Effect.orDie, pushNamespace(id));
