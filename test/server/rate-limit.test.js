import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS, rateLimit } from "../../src/server/rate-limit.js";
import { listen, makeApp } from "./helpers.js";

/** What the load balancer sends: whatever the client put first, then `<client>,<load balancer>`. */
const forwarded = (/** @type {string} */ spoofed, /** @type {string} */ client) => `${spoofed},${client},35.191.0.1`;

describe("the per-address rate limit", () => {
  it("keys on the address the load balancer saw, whatever X-Forwarded-For the client sent", async () => {
    const kit = makeApp({ rateLimit: { max: 3 } });
    kit.app.get("/api/ping", (req, res) => res.json({ ip: req.ip }));
    const served = await listen(kit.app);
    try {
      const call = (/** @type {string} */ header) => fetch(`${served.url}/api/ping`, { headers: { "X-Forwarded-For": header } });

      for (const spoofed of ["1.1.1.1", "2.2.2.2", "3.3.3.3, 4.4.4.4"]) {
        const response = await call(forwarded(spoofed, "203.0.113.9"));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ip: "203.0.113.9" });
      }
      const limited = await call(forwarded("9.9.9.9", "203.0.113.9"));
      assert.equal(limited.status, 429);
      assert.deepEqual(await limited.json(), { error: "rate_limited" });
      assert.ok(Number(limited.headers.get("retry-after")) > 0);

      const other = await call(forwarded("203.0.113.9", "198.51.100.4"));
      assert.equal(other.status, 200, "a different client is not limited by the first one's count");

      const line = kit.lines.find((entry) => entry.msg === "rate.limited");
      assert.ok(line);
      assert.ok(!JSON.stringify(line).includes("203.0.113.9"), "the address is never logged");
    } finally {
      await served.close();
    }
  });

  it("is 2,000 requests per address per 5 minutes, and resets with the window", () => {
    assert.equal(RATE_LIMIT_MAX, 2000);
    assert.equal(RATE_LIMIT_WINDOW_MS, 5 * 60 * 1000);

    let now = 1_000_000;
    const limit = rateLimit({ now: () => now });
    const statuses = (/** @type {string} */ ip, /** @type {number} */ times) => {
      const seen = [];
      for (let index = 0; index < times; index += 1) {
        let status = 200;
        const res = {
          set: () => res,
          status: (/** @type {number} */ code) => {
            status = code;
            return res;
          },
          json: () => res,
        };
        limit(/** @type {any} */ ({ ip }), /** @type {any} */ (res), () => {});
        seen.push(status);
      }
      return seen;
    };

    const first = statuses("203.0.113.9", 2001);
    assert.equal(first.filter((status) => status === 200).length, 2000);
    assert.equal(first.at(-1), 429);
    assert.deepEqual(statuses("198.51.100.4", 1), [200]);

    now += RATE_LIMIT_WINDOW_MS - 1;
    assert.deepEqual(statuses("203.0.113.9", 1), [429]);
    now += 1;
    assert.deepEqual(statuses("203.0.113.9", 1), [200]);
  });
});
