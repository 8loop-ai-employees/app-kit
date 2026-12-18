import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { JobAbort, JobsRuntime } from "../../src/jobs/runtime.js";
import { fireId } from "../../src/jobs/schedules.js";
import { TIMINGS } from "../../src/jobs/timings.js";
import { FakeBoss, FakeClock, FakeState, captureLogger, fakeWatchdog, flush, linesOf } from "./support/fakes.js";

const MIN = 60_000;

/** The wall clock the runtime gives the watchdog, fixed so its deadlines can be asserted exactly. */
const WALL = Date.parse("2026-03-02T10:00:00.000Z");

/** @param {{ concurrency?: number }} [options] */
function setup({ concurrency = 3 } = {}) {
  const clock = new FakeClock();
  const boss = new FakeBoss(clock);
  const state = new FakeState();
  const watchdog = fakeWatchdog();
  const { logger, lines } = captureLogger();
  const rt = new JobsRuntime({ clock, timings: TIMINGS, logger, concurrency, wallNow: () => WALL });
  return { clock, boss, state, watchdog, lines, rt, start: () => rt.start({ boss, state, watchdog }) };
}

/**
 * Holds each `boss.fetch` until the test releases it.
 * @param {FakeBoss} boss
 */
function gateFetch(boss) {
  const real = boss.fetch.bind(boss);
  /** @type {Array<{ batchSize: number, release: () => void }> & { restore?: () => void }} */
  const held = [];
  boss.fetch = (name, options) =>
    new Promise((resolve, reject) => {
      held.push({ batchSize: options.batchSize, release: () => real(name, options).then(resolve, reject) });
    });
  held.restore = () => (boss.fetch = real);
  return held;
}

/** Starts a tick and records when it answers. */
function tickOf(rt, clock) {
  const result = { done: false, at: 0, value: /** @type {any} */ (null) };
  result.promise = rt.runTick().then((value) => {
    Object.assign(result, { done: true, at: clock.now(), value });
    return value;
  });
  return result;
}

describe("jobs.define", () => {
  test("refuses a queue whose expireIn is under 2 or over 13 minutes", () => {
    const { rt } = setup();
    for (const expireIn of [0, 1, 1.99, 13.01, 14, 60, Number.NaN, "5"]) {
      assert.throws(() => rt.define(`q${String(expireIn)}`, () => {}, { expireIn: /** @type {any} */ (expireIn) }), /expireIn/);
    }
    rt.define("two", () => {}, { expireIn: 2 });
    rt.define("thirteen", () => {}, { expireIn: 13 });
  });

  test("defaults expireIn to 5 minutes and gives pg-boss the queue in seconds", async () => {
    const { rt, boss, start } = setup();
    rt.define("default", () => {});
    rt.define("short", () => {}, { expireIn: 2 });
    await start();
    assert.equal(boss.queues.get("default").expireInSeconds, 300);
    assert.equal(boss.queues.get("short").expireInSeconds, 120);
  });

  test("refuses a queue defined after the server started", async () => {
    const { rt, start } = setup();
    await start();
    assert.throws(() => rt.define("late", () => {}), /before the server starts/);
  });
});

describe("a tick", () => {
  test("with nothing due runs one pass, logs one tick line and answers 200", async () => {
    const { rt, clock, boss, lines, start } = setup();
    rt.define("q", () => {});
    await start();
    const tick = tickOf(rt, clock);
    await flush();
    assert.equal(tick.done, true);
    assert.equal(tick.value.status, 200);
    assert.equal(linesOf(lines, "tick").length, 1);
    assert.ok(boss.calls.some((c) => c.op === "supervise"));
  });

  test("whose job runs 12 minutes logs a tick line each minute and answers when it ends", async () => {
    const { rt, clock, lines, start } = setup();
    rt.define("long", (_data, _ctx) => clock.sleep(12 * MIN), { expireIn: 13 });
    await start();
    await rt.send("long", {});
    const tick = tickOf(rt, clock);
    for (let m = 1; m < 12; m++) {
      await clock.advance(MIN);
      assert.equal(tick.done, false, `answered after ${m} minutes`);
    }
    await clock.advance(MIN);
    assert.equal(tick.done, true);
    assert.equal(tick.value.status, 200);
    const elapsed = linesOf(lines, "tick").map((l) => l.elapsedMs);
    assert.deepEqual(elapsed.slice(0, 12), Array.from({ length: 12 }, (_, i) => i * MIN));
    assert.equal(linesOf(lines, "job.completed").length, 1);
  });

  test("fetches nothing from a queue whose expireIn no longer fits in the budget; the next tick runs it", async () => {
    const { rt, clock, boss, start } = setup({ concurrency: 1 });
    rt.define("short", () => clock.sleep(5 * MIN), { expireIn: 6 });
    rt.define("long", () => {}, { expireIn: 10 });
    await start();
    await rt.send("short", {});
    const t0 = clock.now();
    const first = tickOf(rt, clock);
    await clock.advance(MIN);
    const longId = await rt.send("long", {});
    await clock.advance(4 * MIN + 1_000);
    assert.equal(first.done, true, "the tick answers once nothing due fits");
    assert.equal(boss.jobs.get(longId).state, "created");
    assert.ok(
      !boss.calls.some((c) => c.op === "fetch" && c.name === "long" && c.at > t0 + 4 * MIN),
      "no fetch from a 10-minute queue with under 10 minutes of budget left",
    );
    const second = tickOf(rt, clock);
    await flush();
    assert.equal(second.done, true);
    assert.equal(boss.jobs.get(longId).state, "completed");
  });

  test("starts a job sent while it runs with a free slot within seconds", async () => {
    const { rt, clock, boss, lines, start } = setup();
    rt.define("long", () => clock.sleep(5 * MIN), { expireIn: 6 });
    rt.define("quick", () => {});
    await start();
    await rt.send("long", {});
    const tick = tickOf(rt, clock);
    await clock.advance(30_000);

    const sentAt = clock.now();
    const local = await rt.send("quick", { n: 1 });
    await flush();
    assert.equal(boss.jobs.get(local).state, "completed", "a send on this instance wakes the tick at once");

    // Sent by another instance: this one finds it at its next look, a poll interval away.
    const remote = await boss.send("quick", { n: 2 });
    await clock.advance(TIMINGS.pollMs);
    assert.equal(boss.jobs.get(remote).state, "completed");
    const started = linesOf(lines, "job.started").find((l) => l.id === remote);
    assert.ok(started);
    assert.ok(clock.now() - sentAt <= 30_000 + TIMINGS.pollMs);
    await clock.advance(5 * MIN);
    assert.equal(tick.done, true);
  });

  test("answers once its own jobs end, without waiting for a job an overlapping tick started", async () => {
    const { rt, clock, boss, start } = setup();
    rt.define("short", () => clock.sleep(MIN), { expireIn: 2 });
    rt.define("long", () => clock.sleep(5 * MIN), { expireIn: 6 });
    await start();
    await rt.send("short", {});
    const first = tickOf(rt, clock);
    await flush();
    await boss.send("long", {});
    const second = tickOf(rt, clock);
    await flush();
    assert.equal(boss.jobsOf("long")[0].state, "active", "the second tick started the long job");
    await clock.advance(MIN);
    assert.equal(first.done, true, "the first tick answers when its own job ends");
    assert.equal(second.done, false);
    await clock.advance(4 * MIN);
    assert.equal(second.done, true);
  });

  test("that fails mid-way answers only once the jobs it started have ended", async () => {
    const { rt, clock, boss, start } = setup();
    rt.define("long", () => clock.sleep(3 * MIN), { expireIn: 4 });
    await start();
    await rt.send("long", {});
    const realSupervise = boss.supervise.bind(boss);
    let settled = false;
    const tick = rt.runTick().finally(() => (settled = true));
    tick.catch(() => {});
    await flush();
    assert.equal(boss.jobsOf("long")[0].state, "active");
    boss.supervise = async () => {
      throw new Error("connection reset");
    };
    await clock.advance(TIMINGS.passEveryMs);
    await flush();
    assert.equal(settled, false, "the failed pass waits for the running job");
    await clock.advance(3 * MIN);
    await assert.rejects(tick, /connection reset/);
    assert.equal(boss.jobsOf("long")[0].state, "completed");
    boss.supervise = realSupervise;
  });

  test("overlapping ticks never fetch more jobs than there are slots", async () => {
    const { rt, clock, boss, lines, start } = setup({ concurrency: 1 });
    rt.define("q", () => clock.sleep(MIN), { expireIn: 2 });
    await start();
    await boss.send("q", {});
    await boss.send("q", {});
    const held = gateFetch(boss);
    const first = tickOf(rt, clock);
    await flush();
    const second = tickOf(rt, clock);
    await flush();
    assert.deepEqual(held.map((h) => h.batchSize), [1], "the second tick finds the only slot promised");
    held.restore?.();
    held[0].release();
    await flush();
    assert.equal(linesOf(lines, "job.started").length, 1);
    assert.equal(boss.jobsOf("q").filter((j) => j.state === "active").length, 1);
    await clock.advance(2 * MIN + TIMINGS.pollMs);
    assert.deepEqual(boss.jobsOf("q").map((j) => j.state), ["completed", "completed"]);
    assert.equal(first.done && second.done, true);
  });

  test("a schedule fires once per period when the tick is delivered twice or reaches two instances", async () => {
    const a = setup();
    a.rt.define("report", () => {});
    await a.rt.schedule("report", "*/5 * * * *");
    await a.start();
    const b = new JobsRuntime({ clock: a.clock, timings: TIMINGS, logger: captureLogger().logger });
    b.define("report", () => {});
    await b.start({ boss: a.boss, state: a.state, watchdog: fakeWatchdog() });

    await a.clock.advance(11 * MIN);
    await Promise.all([a.rt.runTick(), a.rt.runTick(), b.runTick()]);
    const created = a.boss.schedules.get("report\u0000").createdOn.getTime();
    const expected = [5, 10].map((m) => fireId("report", "", created + m * MIN));
    assert.deepEqual(a.boss.jobsOf("report").map((j) => j.id).sort(), expected.sort());
    await Promise.all([a.rt.runTick(), b.runTick()]);
    assert.equal(a.boss.jobsOf("report").length, 2);
  });

  test("jobs.schedule() on one instance takes effect at the next pass of another", async () => {
    const a = setup();
    a.rt.define("report", () => {});
    await a.start();
    const b = new JobsRuntime({ clock: a.clock, timings: TIMINGS, logger: captureLogger().logger });
    b.define("report", () => {});
    await b.start({ boss: a.boss, state: a.state, watchdog: fakeWatchdog() });

    await a.rt.schedule("report", "0 0 1 1 *");
    await a.clock.advance(3 * MIN);
    await b.runTick();
    assert.equal(a.boss.jobsOf("report").length, 0);

    await a.rt.schedule("report", "* * * * *");
    await a.clock.advance(2 * MIN);
    await b.runTick();
    assert.equal(a.boss.jobsOf("report").length, 2, "the two minutes since B's last pass");
  });

  test("schedules and unschedules made before start are applied at start", async () => {
    const { rt, boss, start } = setup();
    rt.define("q", () => {});
    await rt.schedule("q", "0 * * * *", { a: 1 }, { key: "hourly", tz: "Asia/Kolkata", grace: 20 });
    await rt.schedule("q", "0 2 * * *", null, { key: "nightly" });
    await rt.unschedule("q", "nightly");
    assert.equal(boss.schedules.size, 0);
    await start();
    assert.deepEqual([...boss.schedules.keys()], ["q\u0000hourly"]);
    assert.deepEqual(boss.schedules.get("q\u0000hourly").options, { tz: "Asia/Kolkata", key: "hourly", grace: 20 });
  });

  test("jobs.schedule refuses a seconds field and a bad expression", async () => {
    const { rt } = setup();
    await assert.rejects(rt.schedule("q", "*/10 * * * * *"), /seconds field/);
    await assert.rejects(rt.schedule("q", "not cron"));
    for (const grace of [0, -1, Infinity, Number.NaN, "15"]) {
      await assert.rejects(rt.schedule("q", "* * * * *", null, { grace: /** @type {any} */ (grace) }), /finite positive/, String(grace));
    }
  });
});

describe("job.missed", () => {
  test("is logged for a run that did not start within its grace period", async () => {
    const { rt, clock, boss, lines, start } = setup();
    rt.define("hourly", () => {});
    await start();
    await rt.schedule("hourly", "0 * * * *", null, { grace: 15 });
    // 10:00 fires; no tick reaches the app until 11:20.
    await clock.advance(80 * MIN);
    await rt.runTick();
    const missed = linesOf(lines, "job.missed");
    assert.equal(missed.length, 1);
    assert.equal(missed[0].job, "hourly");
    assert.equal(missed[0].fireAt, "2026-03-02T11:00:00.000Z");
    assert.equal(boss.jobsOf("hourly").length, 1, "the run is still sent, late");
  });

  test("is not logged for a run that started and is still going", async () => {
    const { rt, clock, lines, start } = setup();
    rt.define("hourly", () => clock.sleep(30 * MIN), { expireIn: 13 });
    await start();
    await rt.schedule("hourly", "30 10 * * *", null, { grace: 15 });
    await clock.advance(30 * MIN + 10_000);
    const tick = tickOf(rt, clock);
    await clock.advance(20 * MIN);
    assert.equal(tick.done, false);
    assert.ok(linesOf(lines, "tick").length >= 20);
    assert.equal(linesOf(lines, "job.missed").length, 0);
  });

  test("is still checked by the next pass when a lookup fails", async () => {
    const { rt, clock, boss, lines, start } = setup();
    rt.define("hourly", () => {});
    await start();
    await rt.schedule("hourly", "0 * * * *", null, { grace: 15 });
    await clock.advance(80 * MIN);
    const realFind = boss.findJobs.bind(boss);
    boss.findJobs = async () => {
      throw new Error("connection reset");
    };
    await assert.rejects(rt.runTick(), /connection reset/);
    boss.findJobs = realFind;
    await rt.runTick();
    assert.equal(linesOf(lines, "job.missed").length, 1);
  });

  test("is logged once when two passes check the same fire time", async () => {
    const { rt, clock, lines, boss, start } = setup();
    rt.define("hourly", () => {});
    await start();
    await boss.createQueue("other", { expireInSeconds: 300, retryLimit: 2 });
    await rt.schedule("other", "0 * * * *", null, { grace: 15 });
    await clock.advance(80 * MIN);
    await Promise.all([rt.runTick(), rt.runTick()]);
    assert.equal(linesOf(lines, "job.missed").length, 1);
  });
});

describe("a job", () => {
  test("gets a signal a minute before its expireIn, and the watchdog is armed 30 s after it", async () => {
    const { rt, clock, watchdog, start } = setup();
    /** @type {{ at: number, reason: unknown } | null} */
    let aborted = null;
    rt.define(
      "q",
      (_data, { signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = { at: clock.now(), reason: signal.reason };
            resolve(undefined);
          }),
        ),
      { expireIn: 3 },
    );
    await start();
    await rt.send("q", {});
    const startedAt = clock.now();
    tickOf(rt, clock);
    await flush();
    const [armed] = watchdog.events.filter((e) => e.op === "arm");
    assert.equal(armed.entry.signalAt, WALL + 2 * MIN);
    assert.equal(armed.entry.deadline, WALL + 2 * MIN + 30_000);
    await clock.advance(2 * MIN - 1);
    assert.equal(aborted, null);
    await clock.advance(1);
    assert.equal(aborted?.at, startedAt + 2 * MIN);
    assert.ok(aborted?.reason instanceof JobAbort);
    assert.equal(/** @type {any} */ (aborted?.reason).reason, "expireIn");
    assert.deepEqual(watchdog.events.at(-1), { op: "disarm", key: armed.key });
  });

  test("is completed by passing pg-boss the fetched attempt, and gets its stable id", async () => {
    const { rt, clock, boss, start } = setup();
    /** @type {any} */
    let seen = null;
    rt.define("q", (data, { job }) => {
      seen = { data, job };
    });
    await start();
    const id = await rt.send("q", { x: 1 });
    await rt.runTick();
    assert.deepEqual(seen, { data: { x: 1 }, job: { id, name: "q", retryCount: 0 } });
    const complete = boss.calls.find((c) => c.op === "complete");
    assert.deepEqual(complete?.attempt, { id, retryCount: 0 });
    assert.ok(clock.now());
  });

  test("whose attempt was retried has its outcome discarded rather than settling the retry", async () => {
    const { rt, clock, boss, lines, start } = setup();
    /** @type {() => void} */
    let releaseFirst = () => {};
    rt.define(
      "q",
      (_data, { job }) => (job.retryCount === 0 ? new Promise((resolve) => (releaseFirst = () => resolve(undefined))) : clock.sleep(1_000)),
      { expireIn: 2 },
    );
    await start();
    const id = await rt.send("q", {});
    const tick = tickOf(rt, clock);
    // Expired at 2 minutes, retried after the queue's 30-second delay.
    await clock.advance(2 * MIN + 35_000);
    assert.equal(boss.jobs.get(id).state, "completed", "the retry ran and completed");
    assert.equal(boss.jobs.get(id).retryCount, 1);

    releaseFirst();
    await flush();
    const discarded = linesOf(lines, "job.discarded");
    assert.equal(discarded.length, 1);
    assert.equal(discarded[0].attempt, 0);
    assert.deepEqual(boss.calls.filter((c) => c.op === "complete").map((c) => c.attempt), [
      { id, retryCount: 1 },
      { id, retryCount: 0 },
    ]);
    assert.equal(boss.jobs.get(id).state, "completed");
    await clock.advance(1_000);
    assert.equal(tick.done, true);
  });

  test("that throws logs job.failed with the job name and is failed with its attempt", async () => {
    const { rt, boss, lines, start } = setup();
    rt.define("explode", () => {
      throw new Error("boom");
    });
    await start();
    const id = await rt.send("explode", {});
    await rt.runTick();
    const [failed] = linesOf(lines, "job.failed");
    assert.equal(failed.job, "explode");
    assert.equal(failed.id, id);
    assert.equal(failed.err.message, "boom");
    assert.equal(failed.severity, "ERROR");
    assert.deepEqual(boss.calls.find((c) => c.op === "fail")?.attempt, { id, retryCount: 0 });
    assert.equal(boss.jobs.get(id).state, "retry");
  });

  test("that fails on a database error logs its code and constraint, never the values in its detail", async () => {
    const { rt, lines, start } = setup();
    rt.define("insert", () => {
      throw Object.assign(new Error("duplicate key"), { code: "23505", constraint: "users_email_key", detail: "Key (email)=(asha@example.com) already exists." });
    });
    await start();
    await rt.send("insert", {});
    await rt.runTick();
    const [failed] = linesOf(lines, "job.failed");
    assert.equal(failed.err.code, "23505");
    assert.equal(failed.err.constraint, "users_email_key");
    assert.equal(failed.err.detail, undefined);
    assert.ok(!JSON.stringify(failed).includes("asha@example.com"));
  });
});

describe("a job's settle", () => {
  test("happens after the watchdog is disarmed, so a slow database cannot end the process", async () => {
    const { rt, clock, boss, watchdog, start } = setup();
    rt.define("q", () => {});
    await start();
    await rt.send("q", {});
    /** @type {() => void} */
    let finish = () => {};
    const realComplete = boss.complete.bind(boss);
    boss.complete = (name, attempt) => new Promise((resolve, reject) => (finish = () => realComplete(name, attempt).then(resolve, reject)));
    const tick = tickOf(rt, clock);
    await flush();
    assert.deepEqual(watchdog.events.map((e) => e.op), ["arm", "disarm"], "disarmed while complete is still pending");
    finish();
    await flush();
    assert.equal(tick.done, true);
  });
});

describe("drain", () => {
  test("a job whose fetch returns once draining has begun is not started, and is left for retry", async () => {
    const { rt, clock, boss, lines, start } = setup();
    let ran = 0;
    rt.define("q", () => {
      ran++;
    });
    await start();
    const id = await boss.send("q", {});
    const held = gateFetch(boss);
    const tick = tickOf(rt, clock);
    await flush();
    assert.equal(held.length, 1);
    const draining = rt.drain();
    await flush();
    held[0].release();
    await draining;
    await flush();
    assert.equal(ran, 0);
    assert.equal(tick.done, true);
    assert.equal(tick.value.status, 503);
    assert.equal(boss.jobs.get(id).state, "active", "pg-boss retries it after its expireIn");
    assert.deepEqual(linesOf(lines, "job.not_started").map((l) => l.ids), [[id]]);
    assert.equal(linesOf(lines, "job.started").length, 0);
  });

  test("on SIGTERM no new job starts, running handlers are signalled, and they get 8 seconds", async () => {
    const { rt, clock, boss, lines, start } = setup({ concurrency: 1 });
    /** @type {unknown} */
    let reason = null;
    rt.define("stuck", (_data, { signal }) => {
      signal.addEventListener("abort", () => (reason = signal.reason));
      return clock.sleep(60 * MIN);
    });
    rt.define("queued", () => {});
    await start();
    await rt.send("stuck", {});
    const tick = tickOf(rt, clock);
    await clock.advance(5_000);
    const queued = await rt.send("queued", {});

    let drained = false;
    const draining = rt.drain().then(() => (drained = true));
    await flush();
    assert.equal(tick.done, true);
    assert.equal(tick.value.status, 503);
    assert.equal(/** @type {any} */ (reason).reason, "shutdown");

    await clock.advance(TIMINGS.drainMs - 1);
    assert.equal(drained, false);
    await clock.advance(1);
    await draining;
    assert.equal(drained, true);
    assert.equal(boss.jobs.get(queued).state, "created", "no job starts once draining");
    assert.equal(linesOf(lines, "job.drain_timeout").length, 1);
    assert.equal((await rt.runTick()).status, 503);
  });

  test("ends as soon as signalled handlers finish", async () => {
    const { rt, clock, start } = setup();
    rt.define("polite", (_data, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))));
    await start();
    await rt.send("polite", {});
    tickOf(rt, clock);
    await flush();
    let drained = false;
    rt.drain().then(() => (drained = true));
    await flush();
    assert.equal(drained, true);
  });
});
