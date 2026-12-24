/**
 * Every duration the jobs runtime works to. Production uses `TIMINGS`; tests pass a scaled copy so a
 * "minute" passes in a second.
 *
 * @typedef {object} Timings
 * @property {number} minuteMs      the unit `expireIn` and a schedule's `grace` are counted in
 * @property {number} budgetMs      how long a tick may run jobs: inside Cloud Scheduler's 15-minute
 *                                  attempt deadline and Cloud Run's request timeout
 * @property {number} passEveryMs   a pass on arrival and again this often while the tick is open
 * @property {number} signalLeadMs  a handler's signal fires this long before its `expireIn`
 * @property {number} watchdogMs    a handler still running this long after its signal stops the process
 * @property {number} blockedMs     an event loop blocked this long while a job runs stops the process.
 *                                  With `killDelayMs` it ends before Cloud Run's liveness probe, which
 *                                  acts 50 to 60 s after the loop blocks and says nothing of the job
 * @property {number} killDelayMs   the watchdog's SIGKILL follows its SIGTERM after this long, as Cloud Run's does
 * @property {number} drainMs       on SIGTERM, running jobs get this long to finish
 * @property {number} pollMs        with a free slot, a tick looks for newly due jobs this often
 * @property {number} superviseMonitorSeconds pg-boss's claim on its expiry sweep, shorter than a
 *                                  pass so each pass's `supervise()` runs the sweep
 */

/** @type {Readonly<Timings>} */
export const TIMINGS = Object.freeze({
  minuteMs: 60_000,
  budgetMs: 14 * 60_000,
  passEveryMs: 60_000,
  signalLeadMs: 60_000,
  watchdogMs: 30_000,
  blockedMs: 30_000,
  killDelayMs: 10_000,
  drainMs: 8_000,
  pollMs: 2_000,
  superviseMonitorSeconds: 30,
});

/** A queue's `expireIn`, in minutes: it leaves the handler a minute and fits in a tick's budget. */
export const EXPIRE_IN = Object.freeze({ min: 2, max: 13, default: 5 });

/** A schedule's run is missed when it has not started this many minutes after its fire time. */
export const DEFAULT_GRACE_MINUTES = 15;

/**
 * @param {string} name
 * @param {unknown} expireIn
 * @returns {number} the value, checked
 */
export function checkExpireIn(name, expireIn) {
  if (typeof expireIn !== "number" || !Number.isFinite(expireIn) || expireIn < EXPIRE_IN.min || expireIn > EXPIRE_IN.max) {
    throw new RangeError(
      `jobs: queue "${name}" has expireIn ${String(expireIn)}; it must be from ${EXPIRE_IN.min} to ${EXPIRE_IN.max} minutes`,
    );
  }
  return expireIn;
}
