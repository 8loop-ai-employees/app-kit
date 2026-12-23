# app-kit

`@8loop/app-kit`, what every add-on app is built with: its server, 8loop sign-in, its database and
migrations, jobs driven by the platform's tick, logging, an 8loop API client, and `app-kit check`
and `app-kit dev`. Apps start from `app-template`, which already depends on it. The repo also holds
what deploys them: the reusable `deploy.yml` every app calls.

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
"dependencies": { "@8loop/app-kit": "github:8loop-ai-employees/app-kit#v1.1.1" }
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
| `@8loop/app-kit/browser` | `configure`, `signIn()`, `apiFetch` (the app's own origin only; signs in again once on a 401), `currentUser`, `signOut`, and `followTheme()`: embedded, the app is light or dark as 8loop is around it, from the `8loop:theme` messages of the frame's parent at the issuer's origin; in a tab of its own, as the browser prefers. |
| `@8loop/app-kit/theme.css` | 8loop's design tokens and their Tailwind v4 mapping, after `@import "tailwindcss";`: 8loop's own `ui/src/design-system/tokens/` files, unchanged, with the `dark` variant `followTheme()` sets. |

The platform sets the env the kit reads: `PORT`, `APP_NAME`, `APP_DC`, `NODE_ENV`, `PUBLIC_URL`,
`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `TENANT_ID`, `PLATFORM_TICK_SA`, and the secrets `DATABASE_URL`,
`SESSION_SECRET` and `HOOK_SECRET`. An app may not declare these names.

The kit reads `DATABASE_URL`'s `sslmode` as PostgreSQL's own clients do: the platform's `require`
encrypts the connection without checking the server's certificate, which a CA private to the Cloud SQL
instance signs.

## The command line

- `npx app-kit check [dir]` checks an app repo against the platform's standard: `app.yaml` is valid
  and declares no reserved name, `build` and `start` exist, the image's `Dockerfile` is where `app.yaml`'s `image` says
  (none at the root for the platform's, a regular file at the root for `image: own`), a platform-built
  app's `engines.node` does not ask for a newer Node than the platform's Dockerfile runs, no cron library, no `setInterval` under `server/`, no cookie, no call to 8loop's login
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
app bumps its tag. `MIN_VERSION` is the oldest release the platform deploys: a security fix, or one
an app cannot start without, raises it in the release that carries the fix. `app-kit check` reads `MIN_VERSION` from the kit it runs
from, so an app's own `npm run check` and CI hold it only to the floor its installed release knew;
the current floor is the deploy's, a workflow at the kit's `main`, which fails a lagging app and
names the tag to bump to.

## The deploy

An app's `deploy.yml` calls `.github/workflows/deploy.yml@main` on a push to its `main`. It is not
part of a release: every app deploys through the kit's `main`, and so does a change here the moment
it is pushed. In order, it:

1. checks out the app, and this repo at `main`, and reads `app` and `dc` from `app.yaml`;
   `dcs.json` gives each DC's project, project number and region;
2. runs `app-kit check` from this checkout;
3. builds the app's image for `linux/amd64`, with the platform's `image/Dockerfile` from this checkout,
   or the app's own when `app.yaml` says `image: own`. The app's code runs only here, inside BuildKit,
   which is given none of the runner's environment, and no layer cache, whose token could sign in;
4. signs in as the app's `dep-<app>`, pushes the image tagged with the commit, and writes the release
   (`deploy/release.mjs`): the digest, `app.yaml`'s `env` and `secrets`, the kit's version and the
   commit. It never writes over the release of a newer commit of `main`, and never releases a commit
   a force push has dropped from `main`: the run passes, and its notice says which;
5. waits for the deployer's outcome. The run passes when the release is live or a newer one replaced
   it, and fails with the deployer's reason, or when the outcome is not known in time.

**The image** is the platform's by default: `image/Dockerfile`, with `image/Dockerfile.dockerignore`,
which BuildKit reads in place of any `.dockerignore` in the app. It is read from `main` at each
deploy, so a change to it, a new base image or Node release among them, reaches every app at its next
push once it is on `main`, whatever tag the app pins; a new Node major in it also takes a kit release
whose `engines` admit it, which 8loop's checks hold. Its build stage runs
`npm ci` and `npm run build`; its run stage keeps the production dependencies and the app, as uid
1000 under tini, and runs `node server/index.mjs`. `node deploy/dockerfile.mjs [app dir]` prints the
Dockerfile an app is built with, so the app's CI builds the image the deploy will.

An app that needs another Node version, a system package or another build sets `image: own` in
`app.yaml` and keeps its own `Dockerfile` at its root, `image/Dockerfile` being one to start from; it
then takes base image and Node upgrades itself. Its server is still the kit's `createApp()`. The
platform asks only that the image runs on `linux/amd64`, listens on `PORT`, answers `/health`, and
runs the server under an init. A release that never answers `/health` takes no traffic, and the kit
refuses to start as PID 1, so an image with no init never answers. A shell as the server's parent
passes both and is still wrong: it does not pass SIGTERM on. A kit release must keep working on the
Node versions its `engines` admits.

## Tests

- `npm test`: the unit tests, with no database and no Docker.
- `docker build -f test/Dockerfile --target test .`: the database tests against PostgreSQL 17. With
  a Postgres of your own, `DATABASE_URL=... npm run test:db`; it must offer TLS with a self-signed
  certificate.
- `node test/watchdog/run.mjs`: the watchdog's container test, which needs Docker and takes about
  four minutes.
- `node test/image/run.mjs [app dir]`: the container test of the platform's `image/Dockerfile`, on
  `test/image/app` or an app given. It needs Docker and takes about three minutes.

`ci.yml` runs all four on every pull request and every push to `main`.
