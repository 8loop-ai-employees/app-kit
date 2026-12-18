# Changelog

Every release of `@8loop/app-kit` is a tag `vX.Y.Z`; an app takes one by depending on
`"@8loop/app-kit": "github:8loop-ai-employees/app-kit#vX.Y.Z"`. `MIN_VERSION` is the oldest tag
the platform deploys: `app-kit check` fails an app below it and names the tag to bump to. A
security fix raises it.

## 1.0.0

The first release.

- **Server.** `createApp()`: Express with JSON logs through pino (redacted, with Cloud Logging's
  `severity`) and one line per request, `/health`, `Content-Security-Policy: frame-ancestors` set
  to the issuer's origin, compression, a 1 MB body cap, a per-address rate limit, the platform
  tick route, the SIGTERM drain with shutdown hooks, the `/tmp` usage record, and the built SPA.
- **Sign-in.** `/auth/session` exchanges 8loop's ID token for a 60-minute app session token, with
  no cookie; `requireUser`, `requireRole`, `hooks()` for machine endpoints, and `signUrl` (returned by
  `createApp()`, with the app's own key) / `requireSignedUrl` for media URLs.
- **Browser** (`@8loop/app-kit/browser`): the portals-kit SDK, `signIn()` with
  `openid profile email roles`, `apiFetch`, and the "Sign in" button when an embedded handshake
  times out. The SDK is 8loop's `docs/portals-kit/8loop-app-sdk.js` at commit
  `470a5a7b40c7b61cd8b25242fbd38d0b23c3fa4c`.
- **Data.** `db`, one `pg` pool of 5 shared with the jobs, and `migrate()`, which applies
  `migrations/*.sql` once each, each in a transaction of its own, under an advisory lock; a file
  with a statement that would end that transaction (`BEGIN`, `COMMIT`, `ROLLBACK`…) is refused.
- **Jobs.** `jobs` on pg-boss in the app's database, driven by the platform tick: `define`,
  `send`, `schedule`, `unschedule`.
- **8loop API.** `eightloop`, a client that calls the tenant's 8loop API with the app's
  `EIGHTLOOP_API_KEY`, never a user's credentials.
- **Logging.** `log`, the kit's pino logger.
- **CLI.** `app-kit check`, the platform's standard for an app repo, which reads files and never
  runs the app's code; and `app-kit dev`, which runs the app locally against a Postgres 17 in
  Docker Compose, one project per checkout, and a local OIDC signer, with the ticks run in-process;
  `eightloop` then calls the tenant at `EIGHTLOOP_API_ORIGIN`, the shell's `OIDC_ISSUER`.
- **Hardening.** The dev signer requires PKCE (S256); `signOut()` cancels a sign-in still in
  flight; `apiFetch` retries a streamed body and sends to the URL it checked; `eightloop` calls
  only `https:` (plain `http:` to a loopback host alone) and fails a 2xx that is not JSON; a
  database data exception is logged, and a migration failing on one rejects, by its SQLSTATE, not
  its message; a response that fails after its headers is cut off, not printed whole; the tick route refuses an unauthenticated call before reading its
  body; SIGTERM lets a local tick end before the pool closes; `SESSION_SECRET` must be at least 32
  characters; an ID token without a `kid` is refused.
- `MIN_VERSION` is `1.0.0`.
