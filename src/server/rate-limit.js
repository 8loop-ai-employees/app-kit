/** Cloud Armor's per-address limit; the kit's own is a second line behind it. */
export const RATE_LIMIT_MAX = 2000;
export const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/**
 * A per-address limit over fixed windows. The address is `req.ip`, which Express takes from
 * `X-Forwarded-For` under `trust proxy` 2: the load balancer appends `<client>,<its own>`, so the
 * entry second from the right is the address it saw, and anything a client sent in front of it is
 * ignored. Counts live in this instance's memory, cleared each window.
 *
 * @param {{ max?: number, windowMs?: number, now?: () => number, logger?: import("pino").Logger }} [options]
 * @returns {import("express").RequestHandler}
 */
export function rateLimit({ max = RATE_LIMIT_MAX, windowMs = RATE_LIMIT_WINDOW_MS, now = Date.now, logger } = {}) {
  /** @type {Map<string, number>} */
  let counts = new Map();
  let windowStart = now();

  return (req, res, next) => {
    const at = now();
    if (at - windowStart >= windowMs) {
      counts = new Map();
      windowStart = at - ((at - windowStart) % windowMs);
    }
    const key = req.ip ?? "";
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count <= max) {
      next();
      return;
    }
    // Once per address per window, and without the address, which the kit never logs.
    if (count === max + 1) logger?.warn({ max, windowMs }, "rate.limited");
    res.set("Retry-After", String(Math.max(1, Math.ceil((windowStart + windowMs - at) / 1000))));
    res.status(429).json({ error: "rate_limited" });
  };
}
