## What and why

<!-- What changes, and the problem it solves. Link the issue or plan item (e.g. v6 §4.6). -->

## How it was tested

<!-- Commands you ran and their result. Add tests with every change. -->

- [ ] `bunx ultracite check` is clean
- [ ] Typecheck passes in every package I touched (`bun run check-types`)
- [ ] Unit tests pass in every package I touched (`bun test`; server with `REQUIRE_MONGO=1`)
- [ ] e2e (`bun run --cwd packages/e2e e2e`) passes, or the PR is labelled `e2e`, when a user journey changed

## Checklist

- [ ] Shared contract changes (`packages/shared`) are additive or optional; old agents and clients keep working (`hello.features`, optional fields)
- [ ] Route or schema changes: `bun scripts/generate-api-reference.ts` was run and the regenerated reference is committed
- [ ] New env vars are declared in the app's `.env.schema` and documented
- [ ] User-visible behaviour is documented in `apps/fumadocs/content/docs`
- [ ] No secrets, tokens or customer data in the diff, logs or screenshots
- [ ] Prices in `packages/shared/src/plans.ts` unchanged, or `bun scripts/check-unit-economics.ts` was run against live prices

See [docs/testing.md](../docs/testing.md) for the suites and the required checks.
