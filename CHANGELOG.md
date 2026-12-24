# Changelog

Every release of `@8loop/app-kit` is a tag `vX.Y.Z`; an app takes one by depending on
`"@8loop/app-kit": "github:8loop-ai-employees/app-kit#vX.Y.Z"`. `MIN_VERSION` is the oldest tag
the platform deploys: `app-kit check` fails an app below it and names the tag to bump to. A
security fix, or one an app cannot start without, raises it.

## 1.1.2

- **Jobs.** A job whose handler blocks the event loop is reported: once the loop has been blocked for
  30 seconds, the kit logs `job.failed` for every running job, which alerts the app's owner, and stops
  the process within 10 more. It used to wait for the handler's signal, and Cloud Run's health check
  stopped the instance first, so nothing said which job had failed. A handler that computes for that
  long without a break now stops its process: split the work into several jobs, or let the event loop
  run between its parts with `await setImmediate()`, imported from `node:timers/promises`. Awaiting a
  promise that has already settled does not let it run.

## 1.1.1

- **The database.** An app connects to its Cloud SQL database. The kit now reads `DATABASE_URL`'s
  `sslmode` as PostgreSQL's own clients do; node-postgres took the platform's `sslmode=require` for
  `verify-full`, refused the instance's certificate, and the app exited at start. An app on 1.1.0 or
  older cannot start on the platform, so `MIN_VERSION` is now `1.1.1`: `app-kit check` fails such an
  app until it bumps to `v1.1.1`.

## 1.1.0

- **The image.** The deploy builds an app's image with the platform's Dockerfile, `image/Dockerfile`
  in this repo, read from its main at each deploy, so a new base image or Node release reaches every
  app at its next push. An app that needs another Node version, a system package or another build sets
  `image: own` in app.yaml and keeps its own `Dockerfile` at its root; its server is still the kit's
  `createApp()`. `app-kit check` fails a platform-built app with a `Dockerfile` or `.dockerignore` at
  its root, which the build would not read, an `image: own` app without one, and a platform-built app
  whose `engines.node` asks for a newer Node than the recipe runs. `deploy/dockerfile.mjs`
  prints the Dockerfile an app is built with, for its CI to build the same.
- **The look** (`@8loop/app-kit/theme.css`): 8loop's design tokens and their Tailwind v4 mapping,
  8loop's own files unchanged, light and dark, so an app looks like part of 8loop.
- **The theme** (`followTheme()` in `@8loop/app-kit/browser`): embedded, an app is light or dark as
  8loop is around it, and changes when 8loop's user changes it; in a tab of its own it follows the
  browser's preference.
- **Upgrading from 1.0.1.** The deploy checks an app with the kit's `main`, so an app made from the
  1.0.1 template fails its next deploy until it moves: bump `@8loop/app-kit` to `v1.1.0` and take
  `.github/workflows/ci.yml` from `app-template`, whose image step builds with the Dockerfile the deploy
  picks; then delete the root `Dockerfile` and `.dockerignore` and the `docker` entry in
  `.github/dependabot.yml`, or keep them and set `image: own` in `app.yaml`. Before deleting
  `.dockerignore`, compare it with `image/Dockerfile.dockerignore`: a file it keeps out that the recipe's
  does not would enter the image, so delete that file from the repo first, or keep `image: own`. 1.0.1's
  own check refuses `image` in `app.yaml`, so the bump comes first.

## 1.0.1

- **Logging.** `log` writes each line before the call returns. A job that blocked the event loop could
  lose its `job.started` line, held in memory until the watchdog killed the process.
- **`app-kit check`.** An app owns its image: `check` fails an app with no `Dockerfile` at its root,
  where it refused one before, and no longer asks for Node 22 in `engines.node`. An app made before
  this copies `Dockerfile` and `.dockerignore` from `app-template`.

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
