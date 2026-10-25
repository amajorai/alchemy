# Alchemy Game Cloud

"Vercel for game servers." Customers pick a game (Minecraft Java or Bedrock,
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

- [Bun](https://bun.sh) **1.4.2** (`packageManager` in `package.json`)
- MongoDB 7 or newer (local, Docker or Atlas)
- For production: a Hetzner Cloud account with two projects, a Polar
  organization, a Resend account, and a DNS zone

## Quick start (local, no cloud)

```bash
bun install
# API: fill DATABASE_URL and BETTER_AUTH_SECRET (see apps/server/.env.schema)
cp apps/server/.env.example apps/server/.env
PROVISIONER_DRIVER=local BILLING_MODE=disabled bun run dev
```

- Web app: http://localhost:3001
- API: http://localhost:3000
- Docs: http://localhost:4000

The `local` provisioner driver runs the agent as a child process, so the whole panel
works without Hetzner, Docker or Polar. For the mobile app, copy
`apps/native/.env.example` to `apps/native/.env.local` and run `bun run dev:native`.
See [Local development](apps/fumadocs/content/docs/self-hosting/local-development.mdx)
for details.

## Common commands

| Command | What it does |
| --- | --- |
| `bun run dev` | Every app in development mode (Turborepo) |
| `bun run build` | Build every app |
| `bun run check-types` | Typecheck every package |
| `bun run check` / `bun run fix` | Lint and format with Ultracite (Biome) |
| `bun test` (in a package) | That package's tests |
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

Proprietary. All rights reserved. See [LICENSE](LICENSE).

Minecraft is a trademark of Mojang Synergies AB. NOT AN OFFICIAL MINECRAFT PRODUCT.
NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT. Team Fortress 2 and
Counter-Strike 2 are trademarks of Valve Corporation.
