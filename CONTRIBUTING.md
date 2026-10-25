# Contributing

Thanks for working on Alchemy Game Cloud. This repository is proprietary (see
[LICENSE](LICENSE)); contributions are accepted from members of the team and
contractors under a written agreement.

## Setup

1. Install [Bun](https://bun.sh) **1.4.2** (the `packageManager` version).
2. `bun install && bun run setup` at the repository root. `setup` copies each
   app's `.env.example` to `.env` (never replacing one you have), generates
   `BETTER_AUTH_SECRET` and `WAKER_TOKEN`, downloads the `mongod` binary and
   runs `bun run env:generate`. Every app declares its variables in
   `.env.schema`.
3. `bun run dev:stack` runs MongoDB, a mail inbox (http://127.0.0.1:3999/), the
   API and the web app with the `local` provisioner, without Hetzner, Docker or
   Polar. In a second terminal, `bun run seed` creates demo accounts and a
   server.

See [README.md](README.md) and [ARCHITECTURE.md](ARCHITECTURE.md) for the layout.

## Before you open a pull request

Run, for every package you changed:

```bash
bunx ultracite fix          # format and lint (Biome); must end clean
bun run check-types         # or `bunx tsc --noEmit` in the package
bun test                    # in the package; keep every existing test green
```

`bun run coverage` runs every unit suite with coverage and compares it with the
committed floors; use it before larger changes while CI is unavailable.

Server tests that need MongoDB run against an in-memory server; set
`REQUIRE_MONGO=1` to fail instead of skipping when it can't start. See
[docs/testing.md](docs/testing.md) for every suite, the e2e stack and the
required CI checks. Tests must not assert after a fixed sleep: poll for the
condition with a deadline.

For `apps/fumadocs`, also run `bun run build`: the docs tables are generated from
`@alchemy/shared`, so a catalog change can break the docs build.

## Rules

- **Code standards:** follow [AGENTS.md](AGENTS.md) (Ultracite). No `console.log`,
  no `any` where `unknown` works, no barrel files.
- **The contract is `packages/shared`.** Import through subpaths
  (`@alchemy/shared/plans`). New fields must be optional or defaulted, and new enum
  values must not reach older native and extension builds that parse strictly (gate
  them, as `dtoForClient` does for plan ids). Agents in the field are older than the
  control plane: negotiate new abilities through `hello.features`.
- **Routes:** after changing a route or schema in `packages/shared/src/openapi.ts`,
  run `bun scripts/generate-api-reference.ts` and commit the regenerated docs
  reference.
- **Prices:** never change a price in `packages/shared/src/plans.ts` without running
  `bun scripts/check-unit-economics.ts` against live Hetzner prices. Every price on
  sale must keep at least a 10% margin.
- **Legal text:** a material change to the Terms, Privacy, Acceptable Use or Refund
  templates needs counsel's review and a bump of `LEGAL_VERSION` in
  `packages/shared/src/legal.ts`.
- **Docs:** user-visible behaviour changes need a docs update in
  `apps/fumadocs/content/docs` in the same pull request.
- **Tests:** add tests with every change. Don't commit `.only` or `.skip`, and write
  assertions inside `test()` blocks.
- **Secrets:** never commit `.env` files, tokens or keys.
- **Security issues:** report them privately as described in
  [SECURITY.md](SECURITY.md), never in a public issue or pull request.

## Commits and pull requests

- Keep pull requests focused on one change, with a description of what changed, why,
  and how you tested it.
- Reference the backlog item (for example `B7` or `H8` from `docs/v5-backlog.md`,
  or `L8` from `docs/v6-plan.md`) when there is one.
- CI must be green before merging.
