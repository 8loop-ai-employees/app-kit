import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CronExpressionParser } from "cron-parser";

import { checkCron, fireId, fireTimes, isMissed } from "../../src/jobs/schedules.js";
import { checkExpireIn } from "../../src/jobs/timings.js";

const MIN = 60_000;
const at = (iso) => Date.parse(iso);

describe("fireId", () => {
  test("is a version-5 UUID that every instance derives alike for one fire", () => {
    const id = fireId("report", "", at("2026-03-02T10:00:00Z"));
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(fireId("report", "", at("2026-03-02T10:00:00Z")), id);
  });

  test("differs by schedule name, key and fire time", () => {
    const base = fireId("report", "", at("2026-03-02T10:00:00Z"));
    assert.notEqual(fireId("report2", "", at("2026-03-02T10:00:00Z")), base);
    assert.notEqual(fireId("report", "eu", at("2026-03-02T10:00:00Z")), base);
    assert.notEqual(fireId("report", "", at("2026-03-02T10:01:00Z")), base);
    assert.notEqual(fireId("a\u0000b", "", 0), fireId("a", "b", 0));
  });
});

describe("checkCron", () => {
  test("accepts minute-precision expressions", () => {
    checkCron("* * * * *");
    checkCron("0 9 * * 1-5", "Asia/Kolkata");
    checkCron("0 */5 * * * *");
  });

  test("refuses a seconds field, a bad expression and a bad time zone", () => {
    assert.throws(() => checkCron("*/30 * * * * *"), /seconds field/);
    assert.throws(() => checkCron("15 * * * * *"), /seconds field/);
    assert.throws(() => checkCron("nope"));
    assert.throws(() => checkCron(""), /cron expression/);
    assert.throws(() => checkCron("* * * * *", "Not/AZone"), /time zone/);
  });
});

describe("fireTimes", () => {
  test("resolves an H field to the same minute on every call", () => {
    const hour = () => fireTimes("H * * * *", "UTC", at("2026-03-02T10:00:00Z"), at("2026-03-02T16:00:00Z"), 60).times;
    const first = hour();
    assert.equal(first.length, 6);
    for (let i = 0; i < 20; i++) assert.deepEqual(hour(), first);
  });

  test("lists the fire times after from up to and including to", () => {
    const { times, truncated } = fireTimes("*/5 * * * *", "UTC", at("2026-03-02T10:00:00Z"), at("2026-03-02T10:15:00Z"), 60);
    assert.deepEqual(times.map((t) => new Date(t).toISOString()), [
      "2026-03-02T10:05:00.000Z",
      "2026-03-02T10:10:00.000Z",
      "2026-03-02T10:15:00.000Z",
    ]);
    assert.equal(truncated, false);
  });

  test("includes a to that falls between minutes, and a fire time exactly at it", () => {
    const window = (to) => fireTimes("*/5 * * * *", "UTC", at("2026-03-02T10:00:00Z"), at(to), 60).times.map((t) => new Date(t).toISOString());
    assert.deepEqual(window("2026-03-02T10:09:59.999Z"), ["2026-03-02T10:05:00.000Z"]);
    assert.deepEqual(window("2026-03-02T10:05:00.000Z"), ["2026-03-02T10:05:00.000Z"]);
    assert.deepEqual(window("2026-03-02T10:04:59.999Z"), []);
  });

  test("a window exactly max fire times long is not truncated", () => {
    const { times, truncated } = fireTimes("* * * * *", "UTC", at("2026-03-02T10:00:00Z"), at("2026-03-02T11:00:00Z"), 60);
    assert.equal(times.length, 60);
    assert.equal(truncated, false);
  });

  test("after a year's outage of a minutely schedule takes only the latest max, in max + 1 steps", (t) => {
    // Counted rather than timed, so a busy runner cannot fail it.
    let steps = 0;
    const parse = CronExpressionParser.parse.bind(CronExpressionParser);
    t.mock.method(CronExpressionParser, "parse", (/** @type {any[]} */ ...args) => {
      const it = parse(...args);
      const prev = it.prev.bind(it);
      it.prev = () => {
        steps += 1;
        return prev();
      };
      return it;
    });
    const { times, truncated } = fireTimes("* * * * *", "UTC", at("2025-03-02T10:00:00Z"), at("2026-03-02T10:00:00Z"), 60);
    assert.equal(steps, 61, "walks back from to, not forward through the year");
    assert.equal(times.length, 60);
    assert.equal(truncated, true);
    assert.equal(new Date(times.at(-1) ?? 0).toISOString(), "2026-03-02T10:00:00.000Z");
  });

  test("reads the expression in the schedule's time zone", () => {
    const { times } = fireTimes("0 9 * * *", "Asia/Kolkata", at("2026-03-02T00:00:00Z"), at("2026-03-03T00:00:00Z"), 60);
    assert.deepEqual(times.map((t) => new Date(t).toISOString()), ["2026-03-02T03:30:00.000Z"]);
  });

  test("keeps the latest max fire times and says older ones were left out", () => {
    const { times, truncated } = fireTimes("* * * * *", "UTC", at("2026-03-02T10:00:00Z"), at("2026-03-02T12:00:00Z"), 60);
    assert.equal(times.length, 60);
    assert.equal(truncated, true);
    assert.equal(new Date(times[0]).toISOString(), "2026-03-02T11:01:00.000Z");
    assert.equal(new Date(times.at(-1) ?? 0).toISOString(), "2026-03-02T12:00:00.000Z");
  });

  test("is empty when the window is", () => {
    assert.deepEqual(fireTimes("* * * * *", "UTC", 1000, 1000, 60), { times: [], truncated: false });
  });
});

describe("isMissed", () => {
  const fire = at("2026-03-02T10:00:00Z");
  const grace = 15 * MIN;
  const written = at("2026-03-01T00:00:00Z");

  test("a fire with no job after the schedule was written was missed", () => {
    assert.equal(isMissed(undefined, fire, grace, written), true);
  });

  test("a fire with no job from before the schedule was last written was not", () => {
    assert.equal(isMissed(undefined, fire, grace, fire + MIN), false);
  });

  test("a job never started was missed", () => {
    assert.equal(isMissed({ state: "created", retryCount: 0, startedOn: null }, fire, grace, written), true);
  });

  test("a job started within the grace period, still running or done, was not", () => {
    assert.equal(isMissed({ state: "active", retryCount: 0, startedOn: new Date(fire + grace) }, fire, grace, written), false);
    assert.equal(isMissed({ state: "completed", retryCount: 0, startedOn: new Date(fire + MIN) }, fire, grace, written), false);
  });

  test("a job first started after the grace period was missed", () => {
    assert.equal(isMissed({ state: "completed", retryCount: 0, startedOn: new Date(fire + grace + 1) }, fire, grace, written), true);
  });

  test("a retried or cancelled job was not", () => {
    assert.equal(isMissed({ state: "active", retryCount: 1, startedOn: new Date(fire + 2 * grace) }, fire, grace, written), false);
    assert.equal(isMissed({ state: "cancelled", retryCount: 0, startedOn: null }, fire, grace, written), false);
  });
});

describe("checkExpireIn", () => {
  test("accepts 2 to 13 minutes and refuses anything else", () => {
    for (const ok of [2, 5, 7.5, 13]) checkExpireIn("q", ok);
    for (const bad of [1, 13.5, 0, -5, Number.POSITIVE_INFINITY, Number.NaN, "5", null]) {
      assert.throws(() => checkExpireIn("q", /** @type {any} */ (bad)), RangeError);
    }
  });
});
