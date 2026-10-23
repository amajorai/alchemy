/**
 * Alchemy Game Cloud — "Platform" control-plane stack on Hetzner.
 *
 * The stack lives in packages/infra/src/platform.ts (where `alchemy` and
 * `effect` resolve); this root file is the conventional CLI entrypoint:
 *
 *   bun packages/infra/node_modules/alchemy/bin/cli.js deploy --stage prod
 *
 * See packages/infra/README.md for the required environment.
 */
// biome-ignore lint/performance/noBarrelFile: the CLI entrypoint must default-export the stack defined in packages/infra
export { default } from "./packages/infra/src/platform";
