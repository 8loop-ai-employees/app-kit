import http from "node:http";

import compression from "compression";
import express from "express";

import { KIT } from "../auth/context.js";
import { hooks } from "../auth/hooks.js";
import { createIdTokenVerifier } from "../auth/id-token.js";
import { createDbJtiStore } from "../auth/jti-store.js";
import { deriveKeys } from "../auth/keys.js";
import { sessionRouter } from "../auth/session.js";
import { signUrlWithKey } from "../auth/signed-url.js";
import { closePool, db, migrate } from "../data/db.js";
import { assertNotPid1, drainJobs, mountTick, runTick, startJobs } from "../jobs/index.js";
import { tickAudience } from "../jobs/tick-auth.js";
import { log as defaultLogger } from "../log.js";
import { BODY_LIMIT_BYTES, readConfig } from "./config.js";
import { startDiskUsage } from "./disk-usage.js";
import { mountFinalHandlers } from "./errors.js";
import { startLocalTicks } from "./local-ticks.js";
import { rateLimit } from "./rate-limit.js";
import { requestLog } from "./request-log.js";
import { createShutdown } from "./shutdown.js";
import { mountSpa } from "./spa.js";

/** The load balancer appends `<client>,<load balancer>` to `X-Forwarded-For`. */
const TRUSTED_PROXY_HOPS = 2;

/**
 * @typedef {object} KitDeps  what `start()` and the drain call; tests replace them
 * @property {(options?: { dir?: string }) => Promise<unknown>} migrate
 * @property {() => Promise<unknown>} startJobs
 * @property {() => Promise<unknown>} drainJobs
 * @property {() => Promise<{ status: number }>} runTick
 * @property {() => Promise<unknown>} closePool
 * @property {(app: import("express").Express, options: { audience?: string }) => void} mountTick
 * @property {() => void} assertNotPid1
 * @property {(text: string, params?: unknown[]) => Promise<{ rowCount: number | null }>} query
 */

/**
 * The app's Express server with the kit in front: request ids and request lines, `/health`, the
 * CSP that lets only the issuer frame the app, a per-address rate limit, a 1 MB body cap,
 * compression (never for media), `/auth/session`, `HOOK_SECRET` on `/hooks/*`, and the platform
 * tick. The app adds its routes to `app`; `start()` migrates, starts the job runner, serves the SPA
 * after the app's routes, and listens; SIGTERM drains it. `signUrl` makes media URLs with this app's
 * key, the one `requireSignedUrl` checks.
 *
 * Every option falls back to the env the platform sets (`OIDC_ISSUER`, `OIDC_CLIENT_ID`,
 * `TENANT_ID`, `SESSION_SECRET`, `HOOK_SECRET`, `PUBLIC_URL`, `PORT`, `APP_ENV`).
 *
 * @param {object} [options]
 * @param {string} [options.issuer]
 * @param {string} [options.clientId]
 * @param {string} [options.tenantId]
 * @param {string} [options.sessionSecret]
 * @param {string} [options.hookSecret]
 * @param {string} [options.publicUrl]
 * @param {string} [options.appEnv]
 * @param {number} [options.port]
 * @param {string} [options.distDir]  the built SPA; default `<cwd>/dist`
 * @param {string} [options.migrationsDir]  default `<cwd>/migrations`
 * @param {import("pino").Logger} [options.logger]
 * @param {{ max?: number, windowMs?: number }} [options.rateLimit]
 * @param {{ path?: string, intervalMs?: number, statfs?: any }} [options.diskUsage]
 * @param {import("../auth/jti-store.js").JtiStore} [options.jtiStore]
 * @param {typeof fetch} [options.fetch]  for the issuer's key set
 * @param {number} [options.jwksCooldownMs]
 * @param {() => number} [options.now]
 * @param {Partial<KitDeps>} [options.deps]
 * @param {{ once: (signal: string, listener: () => void) => unknown, off?: (signal: string, listener: () => void) => unknown }} [options.signals]
 * @param {(code: number) => void} [options.exit]
 * @param {{ requestsMs: number, totalMs: number }} [options.shutdownBudget]
 * @param {{ pauseMs?: number }} [options.localTicks]  under `APP_ENV=development`
 */
export function createApp(options = {}) {
  const config = readConfig(options);
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? Date.now;
  /** @type {KitDeps} */
  const deps = {
    migrate,
    startJobs,
    drainJobs,
    runTick,
    closePool,
    mountTick,
    assertNotPid1,
    query: (text, params) => db.query(text, params),
    ...options.deps,
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", TRUSTED_PROXY_HOPS);

  const keys = deriveKeys(config.sessionSecret);
  app.locals[KIT] = {
    config,
    keys,
    logger,
    now,
    jtiStore: options.jtiStore ?? createDbJtiStore(deps.query, { now }),
    verifyIdToken: createIdTokenVerifier({
      issuer: config.issuer,
      clientId: config.clientId,
      tenantId: config.tenantId,
      now,
      fetch: options.fetch,
      cooldownMs: options.jwksCooldownMs,
    }),
  };

  let stopping = false;

  // Before the request line and the limit: the probes call it every few seconds, and it says
  // nothing about the app.
  app.get("/health", (req, res) => {
    res.status(200).end();
  });

  app.use(requestLog(logger));
  app.use((req, res, next) => {
    res.set("Content-Security-Policy", `frame-ancestors ${config.issuerOrigin}`);
    res.set("X-Content-Type-Options", "nosniff");
    if (stopping) res.set("Connection", "close");
    next();
  });
  app.use(rateLimit({ ...options.rateLimit, now, logger }));
  app.use((req, res, next) => {
    if (Number(req.get("content-length") ?? 0) > BODY_LIMIT_BYTES) {
      // Answering before the body is read makes the socket close under a client still sending, which
      // then sees a reset rather than the 413; the front's 32 MiB request cap bounds the drain.
      const answer = () => {
        if (!res.headersSent) res.status(413).json({ error: "payload_too_large" });
      };
      req.once("end", answer);
      req.once("error", () => req.destroy());
      req.resume();
      return;
    }
    next();
  });
  app.use(compression({ filter: shouldCompress }));
  // Ahead of the body parsers: the tick has no body, and a refused one answers 401, never a 400.
  deps.mountTick(app, { audience: tickAudience(config.publicUrl) });

  /** @type {(req: any, res: any, buf: Buffer) => void} */
  const keepRaw = (req, res, buf) => {
    req.rawBody = buf;
  };
  app.use(express.json({ limit: BODY_LIMIT_BYTES, verify: keepRaw }));
  app.use(express.urlencoded({ limit: BODY_LIMIT_BYTES, extended: false, verify: keepRaw }));

  app.use(sessionRouter());
  app.use("/hooks", hooks());

  /** @type {import("./shutdown.js").ShutdownHook[]} */
  const shutdownHooks = [];
  /** @param {import("./shutdown.js").ShutdownHook} hook */
  const onShutdown = (hook) => {
    if (typeof hook !== "function") throw new TypeError("onShutdown takes a function");
    shutdownHooks.push(hook);
  };

  /** @type {Promise<http.Server> | null} */
  let starting = null;

  /**
   * Refuses to run as PID 1, applies pending migrations, starts the job runner, mounts the SPA after
   * the app's routes, listens on `PORT`, starts the `/tmp` record, runs ticks in-process under
   * `APP_ENV=development`, where no platform sends them, and drains on SIGTERM.
   *
   * @param {{ port?: number, host?: string }} [listenOptions]
   * @returns {Promise<http.Server>}
   */
  const start = (listenOptions = {}) => {
    starting ??= (async () => {
      deps.assertNotPid1();
      await deps.migrate(options.migrationsDir ? { dir: options.migrationsDir } : {});
      await deps.startJobs();

      mountSpa(app, config.distDir, logger);
      mountFinalHandlers(app, logger);

      const server = http.createServer(app);
      const port = listenOptions.port ?? config.port;
      try {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, listenOptions.host, () => resolve(undefined));
        });
      } catch (err) {
        // Nothing will serve, so nothing should hold the job runner or the pool either.
        await Promise.allSettled([deps.drainJobs()]);
        await Promise.allSettled([deps.closePool()]);
        throw err;
      }

      const disk = startDiskUsage({ logger, ...options.diskUsage });
      const localTicks =
        config.appEnv === "development" ? startLocalTicks({ runTick: deps.runTick, logger, ...options.localTicks }) : null;
      const shutdown = createShutdown({
        server,
        logger,
        // An in-process tick still running queries the pool, so it ends before the pool closes.
        drainJobs: () => Promise.all([deps.drainJobs(), localTicks?.idle()]),
        closePool: deps.closePool,
        hooks: shutdownHooks,
        exit: options.exit ?? ((code) => process.exit(code)),
        budget: options.shutdownBudget,
        beforeClose: () => {
          stopping = true;
          disk.stop();
          localTicks?.stop();
        },
      });
      const signals = options.signals ?? process;
      signals.once("SIGTERM", () => void shutdown("SIGTERM"));
      signals.once("SIGINT", () => void shutdown("SIGINT"));

      const address = /** @type {import("node:net").AddressInfo} */ (server.address());
      logger.info({ port: address.port }, "server.started");
      return server;
    })();
    return starting;
  };

  /**
   * A media URL `requireSignedUrl` on this app accepts: signed with the key it checks, derived from
   * the secret this app was given.
   * @param {string} path
   * @param {number} [ttlSeconds]
   */
  const signUrl = (path, ttlSeconds) => signUrlWithKey(keys.media, path, ttlSeconds, now);

  return { app, start, onShutdown, signUrl };
}

/**
 * Media is already compressed, and compressing it would break range requests, which an `<audio>`
 * element makes to seek.
 *
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 */
function shouldCompress(req, res) {
  if (req.headers.range) return false;
  const type = String(res.getHeader("Content-Type") ?? "");
  if (/^(audio|video|image)\//i.test(type)) return false;
  return compression.filter(req, res);
}
