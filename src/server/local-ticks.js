export const LOCAL_TICK_PAUSE_MS = 10_000;

/**
 * Runs ticks back to back under `APP_ENV=development`, where no platform sends them. A tick
 * returns once no due job fits and none is running, and the next starts after a short pause, so a
 * job sent locally starts within seconds and a schedule fires within its minute. A refused tick
 * (503: the runtime is draining) ends the loop.
 *
 * @param {object} options
 * @param {() => Promise<{ status: number }>} options.runTick
 * @param {import("pino").Logger} options.logger
 * @param {number} [options.pauseMs]
 * @returns {{ stop: () => void, idle: () => Promise<void> }}
 */
export function startLocalTicks({ runTick, logger, pauseMs = LOCAL_TICK_PAUSE_MS }) {
  let stopped = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void>} */
  let current = Promise.resolve();

  const loop = async () => {
    if (stopped) return;
    try {
      const { status } = await runTick();
      if (status === 503) return;
    } catch (err) {
      logger.error({ err }, "tick.failed");
    }
    if (stopped) return;
    timer = setTimeout(() => {
      current = loop();
    }, pauseMs);
    timer.unref();
  };

  logger.info({ pauseMs }, "tick.local");
  current = loop();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    idle: () => current,
  };
}
