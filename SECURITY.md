# Security policy

Alchemy Game Cloud runs other people's game servers and holds their accounts,
payment links and data. We take reports about its security seriously and are
grateful to everyone who reports a problem responsibly.

## Reporting a vulnerability

**Do not open a public GitHub issue, pull request or discussion for a security
problem.**

Use GitHub's private vulnerability reporting for this repository: open the
**Security** tab and choose **Report a vulnerability**. Only the maintainers can
read the report.

For a problem in one deployment of the platform (ours or a self-hosted one), you
can also email the security contact that deployment publishes in its
[`security.txt`](https://www.rfc-editor.org/rfc/rfc9116):

```
https://<web app host>/.well-known/security.txt
```

Its `Contact:` line is the address to use (the operator sets it with
`SECURITY_CONTACT_EMAIL`, falling back to `SUPPORT_EMAIL` and then the
platform's support address).

Please include:

- what you found and which component it affects (web app, API, mobile app,
  browser extension, game-server agent, waker, infrastructure);
- the steps to reproduce it, with the URLs, requests or a short proof of concept;
- what an attacker could achieve, and any conditions it needs;
- how you'd like to be credited, if at all.

Write in English if you can, and encrypt the report if `security.txt` lists an
`Encryption:` key.

## What happens next

- We acknowledge your report within **3 business days**.
- We confirm or rule out the problem and tell you our assessment and the planned
  fix, usually within **10 business days**.
- We keep you updated until it is fixed, and tell you when the fix is deployed.
- With your permission, we credit you once the fix is out.

We ask that you give us a reasonable time to fix the problem, normally up to
**90 days** from your report, before you disclose it publicly. We'll agree on an
earlier or later date with you when the circumstances call for it.

## Scope

In scope:

- this repository's code: `apps/*` and `packages/*`;
- the platform deployed from it (web app, API, docs site), and the game-server
  VMs and waker VMs it provisions, insofar as the issue is in our code or
  configuration.

Out of scope:

- the games themselves, mods, plugins and modpacks customers install, and the
  third-party images they run in, except where our sandbox fails to contain them
  (see the [security docs](apps/fumadocs/content/docs/security.mdx));
- third-party services (Hetzner, Polar, Resend, Cloudflare, Slack, Discord,
  CurseForge, Modrinth), which have their own programs;
- findings that need a compromised device or browser, physical access, or social
  engineering of our staff or customers;
- missing best-practice headers or banners without a demonstrated impact,
  self-XSS, clickjacking of pages without sensitive actions, rate limits on
  non-sensitive endpoints, and reports from automated scanners alone;
- denial of service, including volumetric attacks and resource exhaustion.

## Rules for research

- Test only against **accounts and servers you own**. Never access, change or
  delete other customers' data; if you reach any by accident, stop, don't keep it,
  and tell us.
- Don't degrade the service: no denial-of-service, load or spam testing, and no
  testing that creates large numbers of servers, emails or notifications.
- Don't attack Hetzner, Polar or other providers' infrastructure through the
  platform.
- Use the minimum access needed to show the problem.

## Safe harbour

> **Placeholder pending legal review.** The wording below states our intent; it
> has not yet been reviewed by counsel and will be replaced by the reviewed text.

We will not pursue or support legal action against you for security research
that follows this policy in good faith. We consider such research authorised
under applicable anti-hacking laws and our Terms of Service, and we will not
treat it as a breach of the Acceptable Use Policy. If a third party takes legal
action against you for research that followed this policy, we will make it known
that your actions were authorised. This does not authorise you to break any law
or to access data that isn't yours. If in doubt, ask us first at the security
contact.

## Supported versions

Alchemy Game Cloud is a hosted service deployed continuously from the `main`
branch. Only the version currently deployed from `main` receives security fixes;
older commits and forks are not supported.

| Component | Supported |
| --- | --- |
| Platform (API, web app, docs, waker) | The deployment from the latest `main` |
| Game-server agent | The current agent bundle; older agents are updated by a redeploy or the next wake (operators can force it with a fleet rollout) |
| Mobile app | The latest store release |
| Browser extension | The latest store release |

## Host-key pinning (v7)

The control plane deploys the game-server agent, the wakers and itself over
SSH. Until v7 those sessions did not verify the VM's host key, so an attacker on
the network path to a freshly created VM could receive the agent bundle and its
per-server token. With `INFRA_HOST_KEYS=1` every VM boots with a host key
derived from a per-stack seed and the deploy pins it (`StrictHostKeyChecking=yes`);
a mismatch fails the deploy with `host_key_mismatch` and alerts the operators
instead of retrying. The threat model, rollout (it replaces VMs) and the
mismatch runbook are in the
[game server stack docs](apps/fumadocs/content/docs/self-hosting/game-server-stack.mdx#host-key-pinning).
Reports of a way around the pin are in scope.

Platform secrets can be rotated without downtime since v7
(`BETTER_AUTH_SECRETS`, `WAKER_TOKEN_PREVIOUS`); see
[Rotating secrets](apps/fumadocs/content/docs/self-hosting/operations.mdx#rotating-secrets).

## Security design

How the platform isolates tenants and protects accounts is documented in
[ARCHITECTURE.md](ARCHITECTURE.md#security-model) and in the user-facing
[security](apps/fumadocs/content/docs/security.mdx) and
[account security](apps/fumadocs/content/docs/account-security.mdx) pages.
