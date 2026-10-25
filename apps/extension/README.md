# Alchemy Game Cloud — browser extension

WXT + React (MV3 for Chrome, MV2 for Firefox).

- **Popup**: session-aware. Signed out → "Sign in on the web" opens `<webUrl>/login`.
  Signed in → server list with status badges, copy connect address, Start / Stop /
  Restart / Wake quick actions, deep links to `<webUrl>/servers/<id>`. Servers
  shared with you by their owner carry a **Shared** badge; quick actions are only
  shown with the `power` permission (`GameServerDto.access`, mirrored without zod
  in `lib/api.ts` `canUse`). Hibernated servers with auto-wake get a "Wakes on join"
  footer (v4 U10); free-trial servers carry a
  **Free · N h left** chip (`GameServerDto.trial`, validated by hand in
  `lib/format.ts` `trialBadge`, yellow below 2 hours, red when used up or
  scheduled for deletion); servers awaiting payment get **Complete payment**
  (owners only, `POST /api/servers/:id/checkout`).
- **Background**: `alarms` poll `GET /api/servers` every minute and set the toolbar
  badge to the number of running servers (`status=active && powerState=running`).
- **Options**: API and web URLs stored in `browser.storage.local`
  (defaults `http://localhost:3000` / `http://localhost:3001`, overridable at build
  time with `WXT_API_URL` / `WXT_WEB_URL`). Saving requests host permission for
  custom origins.

Requests use `credentials: "include"` and reuse the web app's Better Auth cookie.
The extension has no sign-in form of its own, so two-factor authentication and
"Forgot password?" are handled by the web sign-in page (`test/auth.test.ts`
fails if a password or Better Auth sign-in call is ever added here).
Add the extension origin (`chrome-extension://<id>`) to the API server's
`CORS_EXTRA_ORIGINS`.

```sh
bun run dev           # Chrome with HMR
bun run dev:firefox
bun run build         # .output/chrome-mv3
bun run build:firefox # .output/firefox-mv2
bun run compile       # typecheck
```
