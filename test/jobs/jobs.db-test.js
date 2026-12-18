import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import pg from "pg";
import { KIT_SCHEMA } from "../../src/data/kit-schema.js";
import { createBoss } from "../../src/jobs/boss.js";
import { JobsRuntime } from "../../src/jobs/runtime.js";
import { fireId, fireTimes } from "../../src/jobs/schedules.js";
import { pgScheduleState } from "../../src/jobs/state.js";
import { TIMINGS } from "../../src/jobs/timings.js";
import { freshDatabase } from "../data/support/fresh-db.js";
import { captureLogger, linesOf } from "./support/fakes.js";

/** A minute lasts a second, so expireIn 2 is two seconds and each pass is a second apart. */
const T = Object.freeze({
  ...TIMINGS,
  minuteMs: 1000,
  budgetMs: 14_000,
  passEveryMs: 1000,
  signalLeadMs: 1000,
  watchdogMs: 500,
  killDelayMs: 200,
  drainMs: 800,
  pollMs: 200,
  superviseMonitorSeconds: 1,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Real time, moved forward by `offset` so cron fire times come due without waiting minutes. */
function offsetClock() {
  const clock = {
    offset: 0,
    now: () => Date.now() + clock.offset,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
    /** Moves the clock `minutes` ahead, landing half-way through a minute so no fire is borderline. */
    jump(minutes) {
      const now = clock.now();
      clock.offset += minutes * 60_000 + ((30_000 - (now % 60_000) + 60_000) % 60_000);
    },
  };
  return clock;
}

/** @type {Array<() => Promise<void>>} */
let cleanups = [];

afterEach(async () => {
  const pending = cleanups.reverse();
  cleanups = [];
  const errors = [];
  for (const cleanup of pending) {
    try {
      await cleanup();
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, "cleanup failed");
});

async function database() {
  const fresh = await freshDatabase("kit_jobs");
  cleanups.push(() => fresh.drop());
  const setup = new pg.Client({ connectionString: fresh.url });
  await setup.connect();
  try {
    await setup.query(KIT_SCHEMA);
  } finally {
    await setup.end();
  }
  return fresh;
}

/**
 * One app instance: its own pool, pg-boss and runtime on the shared database.
 * @param {string} url
 * @param {{ clock?: any, concurrency?: number, define?: (rt: JobsRuntime) => void }} [options]
 */
async function instance(url, { clock = offsetClock(), concurrency = 3, define = () => {} } = {}) {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const boss = createBoss(pool, T);
  const { logger, lines } = captureLogger();
  const rt = new JobsRuntime({ clock, timings: T, logger, concurrency });
  // Registered before anything starts, so a failed start still stops pg-boss's timers.
  cleanups.push(async () => {
    try {
      if (rt.started) await rt.drain();
      else await boss.stop({ graceful: false, close: false }).catch(() => {});
    } finally {
      await pool.end();
    }
  });
  await boss.start();
  define(rt);
  await rt.start({ boss, state: pgScheduleState((text, params) => pool.query(text, params)) });
  return { pool, boss, rt, lines, clock };
}

/** @param {pg.Pool} pool @param {string} name */
async function jobsOf(pool, name) {
  const { rows } = await pool.query(
    "select id::text, state::text, retry_count from pgboss.job where name = $1 order by created_on, id",
    [name],
  );
  return rows;
}

describe("schedules on pg-boss", () => {
  test("a tick delivered twice and reaching two instances sends each fire once, and each runs once", async () => {
    const { url } = await database();
    const clock = offsetClock();
    /** @type {string[]} */
    const runs = [];
    const define = (rt) => rt.define("report", (_data, { job }) => void runs.push(job.id));
    const a = await instance(url, { clock, define });
    const b = await instance(url, { clock, define });
    await a.rt.schedule("report", "* * * * *");
    const [schedule] = await a.boss.getSchedules();

    clock.jump(3);
    // Every tick settles before any is judged, so none still queries the pool the teardown closes.
    const settled = await Promise.allSettled([a.rt.runTick(), a.rt.runTick(), b.rt.runTick()]);
    for (const s of settled) if (s.status === "rejected") throw s.reason;
    const results = settled.map((s) => /** @type {PromiseFulfilledResult<any>} */ (s).value);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);

    const expected = fireTimes("* * * * *", "UTC", new Date(schedule.createdOn).getTime(), clock.now(), 60).times;
    assert.ok(expected.length >= 3);
    const jobs = await jobsOf(a.pool, "report");
    assert.deepEqual(jobs.map((j) => j.id).sort(), expected.map((t) => fireId("report", "", t)).sort());
    assert.ok(jobs.every((j) => j.state === "completed"));
    assert.deepEqual([...runs].sort(), jobs.map((j) => j.id).sort());

    await Promise.all([a.rt.runTick(), b.rt.runTick()]);
    assert.equal((await jobsOf(a.pool, "report")).length, expected.length);
  });

  test("jobs.schedule() on one instance takes effect on another, and so does unschedule()", async () => {
    const { url } = await database();
    const clock = offsetClock();
    const define = (rt) => rt.define("digest", () => {});
    const a = await instance(url, { clock, define });
    const b = await instance(url, { clock, define });

    await a.rt.schedule("digest", "* * * * *", { kind: "daily" });
    clock.jump(1);
    await b.rt.runTick();
    const fired = await jobsOf(a.pool, "digest");
    assert.ok(fired.length >= 1);
    const started = linesOf(b.lines, "job.started");
    assert.deepEqual(started.map((l) => l.id).sort(), fired.map((j) => j.id).sort(), "B ran the runs A scheduled");

    await a.rt.unschedule("digest");
    clock.jump(2);
    await b.rt.runTick();
    assert.equal((await jobsOf(a.pool, "digest")).length, fired.length);
  });

  test("job.missed is logged once for each run not started within its grace period, however many passes check it", async () => {
    const { url } = await database();
    const clock = offsetClock();
    const a = await instance(url, { clock });
    const b = await instance(url, { clock });
    // A queue no instance runs: its fires are sent and never started.
    await a.boss.createQueue("orphan", { expireInSeconds: 120 });
    await a.rt.schedule("orphan", "* * * * *", null, { grace: 1 });

    clock.jump(2);
    await Promise.all([a.rt.runTick(), b.rt.runTick(), a.rt.runTick()]);
    await Promise.all([a.rt.runTick(), b.rt.runTick()]);

    const missed = [...linesOf(a.lines, "job.missed"), ...linesOf(b.lines, "job.missed")];
    const orphans = await jobsOf(a.pool, "orphan");
    assert.ok(orphans.length >= 2);
    assert.deepEqual(missed.map((l) => l.id).sort(), orphans.map((j) => j.id).sort());
    assert.ok(missed.every((l) => l.job === "orphan" && l.graceMinutes === 1));
  });
});

describe("a tick on pg-boss", () => {
  test("logs a tick line for each pass while a job runs, and answers when it ends", async () => {
    const { url } = await database();
    const a = await instance(url, { define: (rt) => rt.define("steady", () => sleep(3_500), { expireIn: 8 }) });
    await a.rt.send("steady", {});
    const started = Date.now();
    const tick = await a.rt.runTick();
    assert.equal(tick.status, 200);
    assert.ok(Date.now() - started >= 3_500);
    // The cadence itself is pinned on a fake clock in runtime.test.js; here, against a real
    // database, a slow pass may skip a slot, so only the count is bounded.
    const ticks = linesOf(a.lines, "tick").map((l) => l.elapsedMs);
    assert.ok(ticks.length >= 1 && ticks.length <= 4, `at most a pass each scaled minute of 3.5: ${ticks}`);
    assert.ok(ticks.every((ms, i) => i === 0 || ms > ticks[i - 1]), `in order: ${ticks}`);
    assert.equal(tick.counts?.passes, ticks.length);
    assert.equal(tick.counts?.completed, 1);
  });
});

describe("jobs on pg-boss", () => {
  test("a job another instance sends while a tick runs starts within seconds", async () => {
    const { url } = await database();
    /** @type {() => void} */
    let entered = () => {};
    const longEntered = new Promise((resolve) => (entered = () => resolve(undefined)));
    /** @type {() => void} */
    let release = () => {};
    const released = new Promise((resolve) => (release = () => resolve(undefined)));
    const a = await instance(url, {
      define: (rt) => {
        // Held until the quick job starts, so the tick is certainly still running when it is sent.
        rt.define("long", async () => {
          entered();
          await Promise.race([released, sleep(10_000)]);
        });
        rt.define("quick", () => {});
      },
    });
    const b = await instance(url, { define: (rt) => rt.define("quick", () => {}) });
    await a.rt.send("long", {});
    const tick = a.rt.runTick();
    try {
      const first = await Promise.race([longEntered.then(() => "entered"), tick.then(() => "tick answered")]);
      assert.equal(first, "entered", "the tick answered without starting the long job");
      const id = await b.boss.send("quick", {});
      const sentAt = Date.now();
      while (!linesOf(a.lines, "job.started").some((l) => l.id === id)) {
        assert.ok(Date.now() - sentAt < 3_000, "not started while the tick ran");
        await sleep(20);
      }
      assert.ok(Date.now() - sentAt <= T.pollMs + 1_000);
    } finally {
      release();
    }
    await tick;
  });

  test("an attempt cut off with its process is retried, under the same id, once its expireIn has passed", async () => {
    const { url } = await database();
    /** @type {Array<{ id: string, retryCount: number, at: number }>} */
    const runs = [];
    const define = (rt) =>
      rt.define("cut", (_data, { job }) => void runs.push({ ...job, at: Date.now() }), {
        expireIn: 2,
        retryDelay: 0,
        retryBackoff: false,
      });
    const killed = await instance(url, { define });
    const id = await killed.rt.send("cut", {});
    // The killed instance had fetched it and never finished it.
    const [taken] = await killed.boss.fetch("cut", { batchSize: 1 });
    const takenAt = Date.now();
    assert.equal(taken.id, id);
    const startedOn = async () =>
      (await killed.pool.query("select started_on from pgboss.job where id = $1", [id])).rows[0].started_on.getTime();
    const firstStartedOn = await startedOn();

    const next = await instance(url, { define });
    while (!runs.length) {
      assert.ok(Date.now() - takenAt < 10_000, "never retried");
      await next.rt.runTick();
      await sleep(100);
    }
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, id);
    assert.equal(runs[0].retryCount, 1);
    // Both starts on the database's clock: the first attempt's expireIn runs from its started_on.
    const gap = (await startedOn()) - firstStartedOn;
    assert.ok(gap >= 2_000, `retried ${gap} ms after it started`);
    const [job] = await jobsOf(next.pool, "cut");
    assert.equal(job.state, "completed");
  });

  test("a handler's signal fires a minute before expireIn, and a late outcome of an attempt already retried is discarded", async () => {
    const { url } = await database();
    /** @type {Array<{ retryCount: number, abortedAfter?: number, reason?: string }>} */
    const attempts = [];
    /** @type {Awaited<ReturnType<typeof instance>> | undefined} */
    let a;
    a = await instance(url, {
      concurrency: 2,
      define: (rt) =>
        rt.define(
          "stale",
          async (_data, { job, signal }) => {
            const started = Date.now();
            const attempt = { retryCount: job.retryCount };
            attempts.push(attempt);
            signal.addEventListener("abort", () => {
              Object.assign(attempt, { abortedAfter: Date.now() - started, reason: signal.reason.reason });
            });
            if (job.retryCount > 0) return;
            // Outlives its attempt until the retry has completed, so its own outcome arrives late.
            const deadline = Date.now() + 10_000;
            while (!linesOf(a?.lines ?? [], "job.completed").some((l) => l.attempt === 1) && Date.now() < deadline) await sleep(50);
            throw new Error("too late");
          },
          { expireIn: 2, retryDelay: 0, retryBackoff: false },
        ),
    });
    const id = await a.rt.send("stale", {});
    const tick = await a.rt.runTick();
    assert.equal(tick.status, 200);

    assert.deepEqual(attempts.map((x) => x.retryCount), [0, 1]);
    assert.equal(attempts[0].reason, "expireIn");
    assert.ok(Math.abs(/** @type {number} */ (attempts[0].abortedAfter) - 1_000) < 400, `signalled after ${attempts[0].abortedAfter} ms`);

    const [job] = await jobsOf(a.pool, "stale");
    assert.equal(job.id, id);
    assert.equal(job.state, "completed", "the retry's success stands");
    assert.equal(job.retry_count, 1);
    assert.equal(linesOf(a.lines, "job.failed")[0]?.job, "stale");
    assert.deepEqual(
      linesOf(a.lines, "job.discarded").map((l) => l.attempt),
      [0],
    );
    assert.deepEqual(linesOf(a.lines, "job.completed").map((l) => l.attempt), [1]);
  });

  test("a job whose handler throws is failed under its attempt and retried", async () => {
    const { url } = await database();
    let calls = 0;
    const a = await instance(url, {
      define: (rt) =>
        rt.define(
          "flaky",
          () => {
            calls++;
            if (calls === 1) throw new Error("first try fails");
          },
          { retryDelay: 0, retryBackoff: false },
        ),
    });
    await a.rt.send("flaky", {});
    await a.rt.runTick();
    const [failed] = linesOf(a.lines, "job.failed");
    assert.equal(failed.job, "flaky");
    assert.equal(failed.err.message, "first try fails");
    assert.equal(calls, 2);
    const [job] = await jobsOf(a.pool, "flaky");
    assert.equal(job.state, "completed");
    assert.equal(job.retry_count, 1);
  });
});
