# Alchemy Game Cloud

"Vercel for game servers." An open source game server hosting platform
([AGPL-3.0](LICENSE)): run it yourself, or use the hosted service. Customers pick a game (Minecraft Java or Bedrock,
Team Fortress 2, Counter-Strike 2), a plan and an EU region, pay through
[Polar](https://polar.sh), and get their own Hetzner Cloud VM provisioned by
[Alchemy](https://alchemy.run). They manage it from a full web panel, the mobile
app or the browser extension. Servers **hibernate** when nobody plays (the VM is
deleted, the data Volume is kept). With the optional Static IP add-on they keep
their address and **wake when a player joins**.

- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)
- **User and operator docs:** [`apps/fumadocs`](apps/fumadocs) (run it locally
  with `bun run dev` in that folder, then open http://localhost:4000)
- **Launch backlog and runbook:** [docs/v5-backlog.md](docs/v5-backlog.md);
  launch hardening plan: [docs/v6-plan.md](docs/v6-plan.md)
- **Testing:** [docs/testing.md](docs/testing.md)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Security:** report vulnerabilities privately as described in
  [SECURITY.md](SECURITY.md), never in a public issue

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/server` | Hono API on Bun: auth, REST and WebSocket, agent tunnel hub, provisioner, billing, scheduler, notifications, waker API |
| `apps/web` | Next.js landing page, pricing, deploy wizard, dashboard and server panel |
| `apps/native` | Expo (React Native) app |
| `apps/extension` | WXT browser extension (status popup and toolbar badge) |
| `apps/agent` | Daemon on every game VM: runs the game in Docker, files, console, backups, players |
| `apps/waker` | Daemon on the waker VM: answers for hibernated servers and wakes them on join |
| `apps/fumadocs` | Documentation site |
| `packages/shared` | The contract: games, plans and prices, protocol, API DTOs. Import through subpaths such as `@alchemy/shared/plans` |
| `packages/infra` | Alchemy stacks: per-server `game-server.ts`, `customer-base.ts` (shared Firewalls), `platform.ts` (control plane) |
| `packages/db`, `packages/auth`, `packages/ui`, `packages/config` | Mongoose models, Better Auth setup (incl. password reset and 2FA), shared UI primitives, shared TS config |
| `packages/e2e` | Playwright end-to-end suites against a local stack |
| `scripts` | Operator scripts: unit economics, Hetzner preflight, firewall healing, launch smoke test, image digests, backups, API reference |

## Requirements

- [Bun](https://bun.sh) **1.4.2** (`packageManager` in `package.json`; `bun run setup` checks it)
- For local development nothing else: the dev stack downloads its own MongoDB
- For production: MongoDB 7 or newer, a Hetzner Cloud account with two projects,
  a Polar organization, a Resend account, and a DNS zone

## Quick start (local, no cloud)

```bash
bun install && bun run setup   # .env files with generated secrets, mongod binary, typed env
bun run dev:stack              # MongoDB, mail inbox, API and web app; keeps running
bun run seed                   # in a second terminal: demo accounts, a server, a channel
```

- Web app: http://localhost:3001
- API: http://localhost:3000
- Mail inbox (every email the API sends): http://127.0.0.1:3999/

`bun run seed` prints the passwords of `dev@alchemy.localhost` (an operator) and
`member@alchemy.localhost` once and keeps them in `.dev/seed-credentials.json`.
All dev data lives in `.dev/`. The `local` provisioner driver runs each game
server as a child process, so the whole panel works without Hetzner, Docker or
Polar. Add `--with-native` to `dev:stack` to start the Expo app too. See
[Local development](apps/fumadocs/content/docs/self-hosting/local-development.mdx)
for details and running the apps by hand.

## Common commands

| Command | What it does |
| --- | --- |
| `bun run setup` | Prepare a fresh clone: `.env` files, secrets, mongod binary, typed env |
| `bun run dev:stack` / `bun run seed` | The local dev stack and its demo data |
| `bun run dev` | Every app in development mode (Turborepo) |
| `bun run build` | Build every app |
| `bun run check-types` | Typecheck every package |
| `bun run check` / `bun run fix` | Lint and format with Ultracite (Biome) |
| `bun test` (in a package) | That package's tests |
| `bun run coverage` | Every unit suite with coverage, compared with the committed floors (works offline) |
| `bun scripts/generate-api-reference.ts` | Regenerate the docs' API reference after changing a route |
| `HCLOUD_TOKEN=… bun scripts/check-unit-economics.ts` | Compare plan prices with Hetzner's live prices; fails below a 10% margin |
| `HCLOUD_TOKEN=… bun scripts/hetzner-preflight.ts` | Report sold-out plans per launch location |

Both Hetzner checks also run on a schedule in
`.github/workflows/platform-scheduled.yml` (preflight daily, unit economics
weekly) and open an `ops-alert` issue when they fail.

## Pricing at a glance

Prices live in `packages/shared/src/plans.ts` and are guarded by
`scripts/check-unit-economics.ts`. At launch: Spark ($9.99), Ember ($17.99), Blaze
($32.99) and Colossus ($64.99) a month, or per hour in usage mode, plus the Static
IP + wake-on-connect add-on ($4.99 a month). New servers are created in the EU
(fsn1, nbg1, hel1); the US and Singapore are coming soon with a waitlist. See the
[billing docs](apps/fumadocs/content/docs/billing.mdx).

## Deploying

Production runs on Hetzner through the Platform stack (`alchemy.run.ts`) and the
CustomerBase stack. Follow the docs in order:
[Hetzner & Alchemy setup](apps/fumadocs/content/docs/self-hosting/hetzner-and-alchemy.mdx),
[Platform stack](apps/fumadocs/content/docs/self-hosting/platform-stack.mdx),
[Hetzner limits](apps/fumadocs/content/docs/self-hosting/hetzner-limits.mdx) and
the [launch runbook](apps/fumadocs/content/docs/self-hosting/launch-runbook.mdx).
For logs, metrics and alerts in production, see
[Observability](apps/fumadocs/content/docs/self-hosting/observability.mdx).

## License

Alchemy Game Cloud is open source under the
[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).
Copyright (C) 2026 A Major Pte. Ltd.

In short: you may use, change and self-host it, also commercially. If you run a
changed version as a service for other people, you must offer those users the
source of your version under the same license. The license text decides, not
this summary. See [NOTICE](NOTICE) for the copyright notice, the trademark
terms and third-party components.

Minecraft is a trademark of Mojang Synergies AB. NOT AN OFFICIAL MINECRAFT PRODUCT.
NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT. Team Fortress 2 and
Counter-Strike 2 are trademarks of Valve Corporation.
