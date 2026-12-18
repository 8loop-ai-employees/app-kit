/**
 * Cloud Run sends SIGKILL 10 s after SIGTERM, whatever the service's settings. The drain is held
 * inside these bounds so the process exits on its own first.
 */
export const SHUTDOWN_BUDGET = Object.freeze({
  /** In-flight requests and running jobs get this long to finish. */
  requestsMs: 8_500,
  /** Everything, shutdown hooks included, is over by then. */
  totalMs: 9_500,
});

/**
 * @typedef {() => unknown | Promise<unknown>} ShutdownHook
 */

/**
 * The SIGTERM drain: stop accepting connections; at once, tell the job runner to start nothing
 * new and give its running jobs their time, since the platform tick that runs them is itself an
 * in-flight request; wait for in-flight requests; run the app's shutdown hooks in the order they
 * were registered; close the pool last; exit.
 *
 * @param {object} options
 * @param {import("node:http").Server} options.server
 * @param {import("pino").Logger} options.logger
 * @param {() => Promise<unknown>} options.drainJobs
 * @param {() => Promise<unknown>} options.closePool
 * @param {ShutdownHook[]} options.hooks  the app's, read when the drain runs
 * @param {(code: number) => void} options.exit
 * @param {{ requestsMs: number, totalMs: number }} [options.budget]
 * @param {() => void} [options.beforeClose]
 * @returns {(signal: string) => Promise<void>}
 */
export function createShutdown({ server, logger, drainJobs, closePool, hooks, exit, budget = SHUTDOWN_BUDGET, beforeClose }) {
  /** @type {Promise<void> | null} */
  let running = null;

  return (signal) => {
    running ??= drain(signal);
    return running;
  };

  /** @param {string} signal */
  async function drain(signal) {
    // Monotonic, so a wall-clock step cannot eat the budget.
    const started = performance.now();
    const left = () => Math.max(0, budget.totalMs - (performance.now() - started));
    let clean = true;
    const hardStop = setTimeout(() => {
      logger.error({ signal }, "server.stop_timeout");
      exit(1);
    }, budget.totalMs);
    hardStop.unref();

    logger.info({ signal }, "server.stopping");
    beforeClose?.();

    const closed = new Promise((resolve) => server.close(() => resolve(undefined)));
    server.closeIdleConnections();
    const jobsDrained = Promise.resolve()
      .then(drainJobs)
      .catch((error) => {
        clean = false;
        logger.error({ err: error }, "server.drain_jobs_failed");
      });

    const finished = await within(Promise.all([closed, jobsDrained]), budget.requestsMs);
    if (!finished) {
      clean = false;
      logger.warn({ signal }, "server.requests_cut_off");
      server.closeAllConnections();
    }

    for (const hook of [...hooks, closePool]) {
      try {
        if (!(await within(Promise.resolve().then(hook), left()))) {
          clean = false;
          logger.warn("server.shutdown_hook_timeout");
          break;
        }
      } catch (error) {
        clean = false;
        logger.error({ err: error }, "server.shutdown_hook_failed");
      }
    }

    clearTimeout(hardStop);
    logger.info({ signal, durationMs: Math.round(performance.now() - started) }, "server.stopped");
    exit(clean ? 0 : 1);
  }
}

/**
 * @param {Promise<unknown>} promise
 * @param {number} ms
 * @returns {Promise<boolean>}  whether it settled in time
 */
async function within(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return /** @type {boolean} */ (await Promise.race([promise.then(() => true), timeout]));
  } finally {
    clearTimeout(timer);
  }
}
