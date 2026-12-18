# app-kit

`@8loop/app-kit`, what every add-on app is built with: its server, 8loop sign-in, its database and
migrations, jobs driven by the platform's tick, logging, an 8loop API client, and `app-kit check`
and `app-kit dev`. Apps start from `app-template`, which already depends on it. The reusable
`deploy.yml` every app calls is a placeholder that fails with that message until the platform's
image recipe and release hand-off arrive with a later release.

The repo is public, so an app installs the kit and calls its workflow with no token. It holds no
secrets and no customer names. Of the teams, only `apps-engineers` can write to it; org owners can
too, as on every repo.

## Where the code is reviewed

This repo is a copy of `terraform/apps/github/seed/app-kit/` in 8loop's repository. It is written
and reviewed there, and an engineer pushes it here after it merges, then tags the release. Change it
there: a change made here is overwritten by the next push, and 8loop's `check_org.py` fails while
this repo's `main` differs from the copy.

## Using it

An app depends on a release tag:

```json
"dependencies": { "@8loop/app-kit": "github:8loop-ai-employees/app-kit#v1.0.0" }
```

```js
// server/index.mjs
import { createApp, db, jobs, requireUser } from "@8loop/app-kit";

const { app, start } = createApp();

jobs.define("notes.index", async (data, { signal }) => {
  // Idempotent, finishes before its signal fires, and stops when it does.
});

app.get("/api/notes", requireUser, async (req, res) => {
  const { rows } = await db.query("select id, body from notes order by id");
  res.json(rows);
});

await start();
```

```js
// src/main.jsx
import { apiFetch, configure, signIn } from "@8loop/app-kit/browser";
```

| Export | What it is |
|---|---|
| `createApp()` | `{ app, start, onShutdown, signUrl }`. `app` is Express with the kit's middleware in front: JSON request logs, `/health`, `frame-ancestors` set to the issuer's origin, a 1 MB body cap (on a declared `Content-Length` and on the JSON and form bodies it parses; a route that reads the raw stream itself, an upload say, sets its own limit), 2,000 requests per client address per 5 minutes, `/auth/session`, the tick route and the `/hooks` guard. The app adds its routes; `start()` refuses PID 1, runs `migrate()`, starts the jobs, serves the built SPA from `dist/` and listens on `PORT`. On SIGTERM it waits up to 8.5 seconds for in-flight requests, closes any still open, runs the `onShutdown` hooks and exits within 10 seconds, before Cloud Run's SIGKILL. |
| `requireUser`, `requireRole(role)` | Route guards on the app's session token, which `/auth/session` issues for 8loop's ID token; `req.user` holds the user, their tenant and roles. No cookie is ever set. |
| `hooks()` | The guard `createApp()` already puts on `/hooks`, for a machine endpoint mounted elsewhere: an `X-Hook-Signature: sha256=<hex>` HMAC of the body with `HOOK_SECRET`, or `Authorization: Bearer <HOOK_SECRET>`, which proves the caller holds the secret but signs nothing. |
| `signUrl(path, ttlSeconds)`, `requireSignedUrl` | A media URL that works without a session for up to 10 minutes. Sign with the `signUrl` that `createApp()` returns: it uses the key `requireSignedUrl` checks, from the secret the app was given. The `signUrl` export derives it from `SESSION_SECRET`. |
| `db`, `migrate()` | One `pg` pool of 5, shared with the jobs; `migrations/*.sql` applied once each, in order, at start, each in a transaction of its own. A file holding `BEGIN`, `COMMIT`, `ROLLBACK` or another statement that would end that transaction is refused. |
| `jobs` | `define(name, handler, { expireIn })`, `send`, `schedule(name, cron)`, `unschedule`. A handler gets `(data, { signal, job })`; `expireIn` is 2 to 13 minutes, 5 by default, and the signal fires a minute before it. |
| `eightloop` | The tenant's 8loop API, with `EIGHTLOOP_API_KEY`. |
| `log` | The kit's pino logger. |
| `@8loop/app-kit/browser` | `configure`, `signIn()`, `apiFetch` (the app's own origin only; signs in again once on a 401), `currentUser`, `signOut`. |

The platform sets the env the kit reads: `PORT`, `APP_NAME`, `APP_DC`, `NODE_ENV`, `PUBLIC_URL`,
`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `TENANT_ID`, `PLATFORM_TICK_SA`, and the secrets `DATABASE_URL`,
`SESSION_SECRET` and `HOOK_SECRET`. An app may not declare these names.

## The command line

- `npx app-kit check [dir]` checks an app repo against the platform's standard: `app.yaml` is valid
  and declares no reserved name, `build` and `start` exist, `engines.node` is 22, there is no
  Dockerfile, no cron library, no `setInterval` under `server/`, no cookie, no call to 8loop's login
  API, the server uses `createApp()`, the kit tag is at least `MIN_VERSION`, no file outside `node_modules/`, `.git/`
  and `dist/` is over 1 MB, and `.csv`, `.json` and `.sql` files under `fixtures/` or `data/` are
  listed in `app.yaml` as synthetic. It reads files
  only: it never installs anything and never runs the app's code.
- `npx app-kit dev [dir]` runs the app locally: a Postgres 17 through Docker Compose, one project
  per checkout, a local OIDC signer to sign in with (refused unless `APP_ENV=development`), and
  `npm run dev`. Since `OIDC_ISSUER` is then the signer, the shell's `OIDC_ISSUER` (or
  `EIGHTLOOP_API_ORIGIN`) is passed as `EIGHTLOOP_API_ORIGIN`, which `eightloop` calls under
  `APP_ENV=development` only; a nonempty `EIGHTLOOP_API_ORIGIN` wins over `OIDC_ISSUER`. Under
  `APP_ENV=development`, where no platform sends ticks, `start()` runs one in-process 10 seconds
  after the last one ends, so jobs and schedules run locally. `APP_KIT_DOCKER=podman` uses `podman compose`, which
  needs a compose provider installed.

## Versions

Every release is a tag `vX.Y.Z`, with its entry in `CHANGELOG.md`. A fix reaches an app when the
app bumps its tag. `MIN_VERSION` is the oldest release the platform deploys: a security fix raises
it in the release that carries the fix. `app-kit check` reads `MIN_VERSION` from the kit it runs
from, so an app's own `npm run check` and CI hold it only to the floor its installed release knew;
the current floor is the deploy's, a workflow at the kit's `main`, which fails a lagging app and
names the tag to bump to. That deploy is not released yet.

## Tests

- `npm test`: the unit tests, with no database and no Docker.
- `docker build -f test/Dockerfile --target test .`: the database tests against PostgreSQL 17. With
  a Postgres of your own, `DATABASE_URL=... npm run test:db`.
- `node test/watchdog/run.mjs`: the watchdog's container test, which needs Docker and takes about
  four minutes.

`ci.yml` runs all three on every pull request and every push to `main`.
