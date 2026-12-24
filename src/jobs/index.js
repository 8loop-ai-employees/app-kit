import { getPool, withSchemaLock } from "../data/db.js";
import { log } from "../log.js";
import { createBoss } from "./boss.js";
import { JobsRuntime } from "./runtime.js";
import { pgScheduleState } from "./state.js";
import { verifyTickToken } from "./tick-auth.js";
import { assertNotPid1, startWatchdog } from "./watchdog.js";

export { assertNotPid1 };
export { JobAbort } from "./runtime.js";

const runtime = new JobsRuntime();

/**
 * The app's jobs, run by pg-boss in the app's database inside the platform's tick.
 *
 * - `define(name, handler, { expireIn })`: a queue; `expireIn` in minutes, 2 to 13, default 5. The
 *   handler is called `handler(data, { signal, job })`; `signal` fires a minute before `expireIn`
 *   and on shutdown, and `job.id` is stable across retries, for use as an idempotency key.
 * - `send(name, data, options)`: run soon.
 * - `schedule(name, cron, data?, { tz, key, grace })` and `unschedule(name, key?)`: stored in the
 *   database, so a change on one instance holds on every instance.
 */
export const jobs = Object.freeze({
  /** @type {JobsRuntime["define"]} */
  define: (name, handler, options) => runtime.define(name, handler, options),
  /** @type {JobsRuntime["send"]} */
  send: (name, data, options) => runtime.send(name, data, options),
  /** @type {JobsRuntime["schedule"]} */
  schedule: (name, cron, data, options) => runtime.schedule(name, cron, data, options),
  /** @type {JobsRuntime["unschedule"]} */
  unschedule: (name, key) => runtime.unschedule(name, key),
});

/**
 * Registers `POST /_platform/tick`. It needs no session and no hook secret: it verifies the
 * platform's Google ID token before anything else, and answers 401 to anything else.
 * @param {import("express").Express | import("express").Router} app
 * @param {import("./tick-auth.js").TickAuthOptions & { runtime?: Pick<JobsRuntime, "runTick"> }} [options]
 */
export function mountTick(app, options = {}) {
  const target = options.runtime ?? runtime;
  app.post("/_platform/tick", async (req, res) => {
    const verdict = await verifyTickToken(req.get("authorization"), options);
    if (!verdict.ok) {
      log.warn({ reason: verdict.reason }, "tick.refused");
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    try {
      const { status, counts } = await target.runTick();
      res.status(status).json(counts ?? {});
    } catch (err) {
      log.error({ err }, "tick.failed");
      res.status(500).json({ error: "tick failed" });
    }
  });
}

/**
 * Starts pg-boss on the app's pool and the watchdog thread; call after `migrate()`.
 * @param {{ concurrency?: number, timings?: import("./timings.js").Timings }} [options]
 */
export async function startJobs(options = {}) {
  runtime.configure(options);
  const boss = createBoss(getPool(), runtime.timings);
  // pg-boss installs its schema at its first start; two instances doing so at once collide.
  await withSchemaLock(() => boss.start());
  /** @type {ReturnType<typeof startWatchdog> | undefined} */
  let watchdog;
  try {
    watchdog = startWatchdog({ killDelayMs: runtime.timings.killDelayMs, blockedMs: runtime.timings.blockedMs });
    await runtime.start({ boss, state: pgScheduleState((text, params) => getPool().query(text, params)), watchdog });
  } catch (err) {
    await watchdog?.stop();
    await boss.stop({ graceful: false, close: false });
    throw err;
  }
}

/** On SIGTERM: no new job starts, and running jobs get up to 8 seconds. */
export function drainJobs() {
  return runtime.drain();
}

/**
 * Runs one tick in this process, as `POST /_platform/tick` does, without its token: for
 * `app-kit dev`, where no platform sends ticks, and for tests.
 */
export function runTick() {
  return runtime.runTick();
}
