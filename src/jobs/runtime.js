import { log as defaultLog } from "../log.js";
import { checkCron, fireId, fireTimes, isMissed } from "./schedules.js";
import { DEFAULT_GRACE_MINUTES, EXPIRE_IN, TIMINGS, checkExpireIn } from "./timings.js";

/** A pass sends at most this many fire times of one schedule; leaving older ones out is logged. */
const MAX_FIRES = 60;
/** A pass checks at most this many fire times of one schedule for a missed run. */
const MAX_CHECKED = 60;

/**
 * @typedef {object} Clock
 * @property {() => number} now epoch ms
 * @property {(fn: () => void, ms: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 */

/** @type {Clock} */
export const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
};

/**
 * The part of pg-boss the runtime uses.
 * @typedef {object} Boss
 * @property {(name: string) => Promise<object | null>} getQueue
 * @property {(name: string, options: object) => Promise<void>} createQueue
 * @property {(name: string, options: object) => Promise<void>} updateQueue
 * @property {(name: string, data: object | null, options?: object) => Promise<string | null>} send
 * @property {(name: string, options: { batchSize: number }) => Promise<Array<{ id: string, name: string, data: any, retryCount: number, expireInSeconds: number }>>} fetch
 * @property {(name: string, attempt: { id: string, retryCount: number }, data?: object) => Promise<{ affected: number }>} complete
 * @property {(name: string, attempt: { id: string, retryCount: number }, data?: object) => Promise<{ affected: number }>} fail
 * @property {() => Promise<void>} supervise
 * @property {() => Promise<Array<{ name: string, key: string, cron: string, timezone: string, data?: object, options?: any, createdOn: Date, updatedOn: Date }>>} getSchedules
 * @property {(name: string, cron: string, data: object | null, options: object) => Promise<void>} schedule
 * @property {(name: string, key?: string) => Promise<void>} unschedule
 * @property {(name: string, options: { id: string }) => Promise<Array<{ state: string, retryCount: number, startedOn: Date | null }>>} findJobs
 * @property {(options: object) => Promise<void>} stop
 */

/**
 * @typedef {object} JobInfo
 * @property {string} id     stable across retries: the job's idempotency key
 * @property {string} name   the queue
 * @property {number} retryCount 0 on the first attempt
 *
 * @callback Handler
 * @param {any} data
 * @param {{ signal: AbortSignal, job: JobInfo }} context
 * @returns {unknown}
 *
 * @typedef {object} DefineOptions
 * @property {number} [expireIn] minutes, 2 to 13, default 5: an attempt still active this long is retried
 * @property {number} [retryLimit] default 2
 * @property {number} [retryDelay] seconds, default 30
 * @property {boolean} [retryBackoff] default true
 * @property {number} [retryDelayMax] seconds
 *
 * @typedef {object} ScheduleOptions
 * @property {string} [tz] IANA time zone the expression is read in, default UTC
 * @property {string} [key] for more than one schedule on a queue
 * @property {number} [grace] minutes, default 15: a run not started this long after its fire time logs `job.missed`
 * @property {number} [priority]
 */

/** Why a handler's signal fired: `expireIn` (its attempt is about to expire) or `shutdown` (SIGTERM). */
export class JobAbort extends Error {
  /** @param {"expireIn" | "shutdown"} reason */
  constructor(reason) {
    super(reason === "expireIn" ? "the job's attempt expires in a minute" : "the process is shutting down");
    this.name = "JobAbort";
    this.reason = reason;
  }
}

const NO_WATCHDOG = { arm() {}, disarm() {}, async stop() {} };

/**
 * Defines queues and schedules, and runs due jobs inside each platform tick: pg-boss polls nothing
 * and fires no cron of its own, since an instance has CPU only while it serves a request.
 */
export class JobsRuntime {
  /** @type {Map<string, { name: string, handler: Handler, expireIn: number, options: DefineOptions }>} */
  #queues = new Map();
  /** @type {Array<() => Promise<void>>} */
  #pending = [];
  /** @type {Boss | null} */
  #boss = null;
  /** @type {import("./state.js").ScheduleState | null} */
  #state = null;
  /** @type {import("./watchdog.js").Watchdog} */
  #watchdog = NO_WATCHDOG;
  #clock;
  /** The watchdog's thread reads the wall clock, so its deadlines are on it, not on `#clock`. */
  #wallNow;
  #timings;
  #log;
  #concurrency;
  #started = false;
  /** @type {Promise<void> | null} */
  #draining = null;
  /** @type {Map<string, { promise: Promise<void>, abort: AbortController }>} */
  #running = new Map();
  /** Slots promised to fetches still awaiting pg-boss, so overlapping ticks cannot overfill. */
  #reserved = 0;
  /** @type {Set<() => void>} */
  #wakers = new Set();
  #rotation = 0;

  /**
   * @param {{ clock?: Clock, timings?: import("./timings.js").Timings, logger?: import("pino").Logger, concurrency?: number, wallNow?: () => number }} [options]
   */
  constructor({ clock = systemClock, timings = TIMINGS, logger = defaultLog, concurrency = 3, wallNow = Date.now } = {}) {
    this.#clock = clock;
    this.#wallNow = wallNow;
    this.#timings = timings;
    this.#log = logger;
    this.#concurrency = concurrency;
  }

  get timings() {
    return this.#timings;
  }

  get started() {
    return this.#started;
  }

  /**
   * Changes how the runtime runs; only before `start()`.
   * @param {{ clock?: Clock, timings?: import("./timings.js").Timings, logger?: import("pino").Logger, concurrency?: number }} options
   */
  configure({ clock, timings, logger, concurrency }) {
    if (this.#started) throw new Error("jobs: already started");
    if (clock) this.#clock = clock;
    if (timings) this.#timings = timings;
    if (logger) this.#log = logger;
    if (concurrency) this.#concurrency = concurrency;
  }

  /**
   * Defines a queue and its handler. Define every queue before the server starts.
   * @param {string} name
   * @param {Handler} handler
   * @param {DefineOptions} [options]
   */
  define(name, handler, options = {}) {
    if (this.#started) throw new Error(`jobs.define("${name}"): define queues before the server starts`);
    if (typeof name !== "string" || !name) throw new TypeError("jobs.define: name must be a non-empty string");
    if (typeof handler !== "function") throw new TypeError(`jobs.define("${name}"): handler must be a function`);
    if (this.#queues.has(name)) throw new Error(`jobs.define("${name}"): already defined`);
    const { expireIn = EXPIRE_IN.default, ...rest } = options;
    checkExpireIn(name, expireIn);
    this.#queues.set(name, { name, handler, expireIn, options: rest });
  }

  /**
   * @param {{ boss: Boss, state: import("./state.js").ScheduleState, watchdog?: import("./watchdog.js").Watchdog }} deps
   */
  async start({ boss, state, watchdog = NO_WATCHDOG }) {
    if (this.#started) throw new Error("jobs: already started");
    for (const q of this.#queues.values()) checkExpireIn(q.name, q.expireIn);
    this.#boss = boss;
    this.#state = state;
    this.#watchdog = watchdog;
    for (const q of this.#queues.values()) {
      const options = this.#queueOptions(q);
      if (await boss.getQueue(q.name)) await boss.updateQueue(q.name, options);
      else await boss.createQueue(q.name, options);
    }
    for (const apply of this.#pending) await apply();
    this.#pending = [];
    this.#started = true;
  }

  /** @param {{ expireIn: number, options: DefineOptions }} q */
  #queueOptions({ expireIn, options }) {
    return {
      expireInSeconds: Math.max(1, Math.round((expireIn * this.#timings.minuteMs) / 1000)),
      retryLimit: options.retryLimit ?? 2,
      retryDelay: options.retryDelay ?? 30,
      retryBackoff: options.retryBackoff ?? true,
      ...(options.retryDelayMax !== undefined && { retryDelayMax: options.retryDelayMax }),
    };
  }

  /**
   * Queues a job to run soon: at the next tick, or within seconds while one runs with a free slot.
   * @param {string} name
   * @param {object | null} [data]
   * @param {object} [options] pg-boss send options; `expireIn` is the queue's
   * @returns {Promise<string | null>} the job id, or null when a job with `options.id` already exists
   */
  async send(name, data = null, options = {}) {
    const boss = this.#requireStarted("send");
    if (options && ("expireInSeconds" in options || "expireIn" in options)) {
      throw new Error(`jobs.send("${name}"): expireIn is set per queue, with jobs.define`);
    }
    const id = await boss.send(name, data, options);
    this.#wake();
    return id;
  }

  /**
   * Creates or changes a schedule. It is stored in the database, so a change made on one instance
   * takes effect on every instance at its next pass.
   * @param {string} name the queue
   * @param {string} cron
   * @param {object | null} [data]
   * @param {ScheduleOptions} [options]
   */
  async schedule(name, cron, data = null, options = {}) {
    const { tz = "UTC", key = "", grace = DEFAULT_GRACE_MINUTES, priority } = options;
    checkCron(cron, tz);
    if (!Number.isFinite(grace) || grace <= 0) throw new RangeError(`jobs.schedule("${name}"): grace must be a finite positive number of minutes`);
    const stored = { tz, key, grace, ...(priority !== undefined && { priority }) };
    if (!this.#started) {
      this.#pending.push(() => /** @type {Boss} */ (this.#boss).schedule(name, cron, data, stored));
      return;
    }
    await /** @type {Boss} */ (this.#boss).schedule(name, cron, data, stored);
  }

  /**
   * @param {string} name
   * @param {string} [key]
   */
  async unschedule(name, key = "") {
    if (!this.#started) {
      this.#pending.push(() => /** @type {Boss} */ (this.#boss).unschedule(name, key));
      return;
    }
    await /** @type {Boss} */ (this.#boss).unschedule(name, key);
  }

  /** @param {string} what */
  #requireStarted(what) {
    if (!this.#started || !this.#boss) throw new Error(`jobs.${what}: jobs have not started`);
    return this.#boss;
  }

  /**
   * Handles one tick: a pass on arrival and each minute, and due jobs between them, until nothing
   * due fits in the budget and none of the jobs this tick started runs. Jobs another tick started
   * are that tick's to wait for.
   * @returns {Promise<{ status: number, counts: Record<string, number> | null }>}
   */
  async runTick() {
    if (!this.#started || this.#draining) return { status: 503, counts: null };
    const t0 = this.#clock.now();
    const tick = {
      t0,
      budgetEnd: t0 + this.#timings.budgetMs,
      counts: { passes: 0, fired: 0, missed: 0, started: 0, completed: 0, failed: 0 },
      /** @type {Set<string>} */
      running: new Set(),
    };
    let nextPass = t0;
    try {
      while (!this.#draining) {
        if (this.#clock.now() >= nextPass) {
          await this.#pass(tick);
          while (nextPass <= this.#clock.now()) nextPass += this.#timings.passEveryMs;
        }
        const fetched = await this.#fill(tick);
        if (this.#draining || (fetched === 0 && tick.running.size === 0)) break;
        const free = this.#running.size < this.#concurrency;
        await this.#waitForChange(Math.min(nextPass, free ? this.#clock.now() + this.#timings.pollMs : Infinity));
      }
    } catch (err) {
      // The jobs this tick started run on its request's CPU, so it answers only once they end;
      // admission let each start only if it fits the budget, which bounds the wait.
      await Promise.allSettled([...tick.running].map((key) => this.#running.get(key)?.promise));
      throw err;
    }
    return { status: this.#draining ? 503 : 200, counts: { ...tick.counts, running: this.#running.size } };
  }

  /** @param {{ t0: number, counts: Record<string, number> }} tick */
  async #pass(tick) {
    const boss = /** @type {Boss} */ (this.#boss);
    const at = this.#clock.now();
    const schedules = await boss.getSchedules();
    const progress = [];
    for (const s of schedules) {
      const { fired, loaded } = await this.#fire(s, at);
      tick.counts.fired += fired;
      progress.push(loaded);
    }
    await boss.supervise();
    for (const [i, s] of schedules.entries()) tick.counts.missed += await this.#checkMissed(s, progress[i], at);
    tick.counts.passes++;
    this.#log.info({ ...tick.counts, running: this.#running.size, elapsedMs: this.#clock.now() - tick.t0 }, "tick");
  }

  /**
   * Sends a job for every fire time since the last pass, each with an id derived from the
   * schedule and the fire time.
   * @param {Awaited<ReturnType<Boss["getSchedules"]>>[number]} s
   * @param {number} at
   */
  async #fire(s, at) {
    const boss = /** @type {Boss} */ (this.#boss);
    const state = /** @type {import("./state.js").ScheduleState} */ (this.#state);
    const createdAt = new Date(s.createdOn).getTime();
    const loaded = await state.load(s.name, s.key, createdAt);
    const { times, truncated } = fireTimes(s.cron, s.timezone, Math.max(loaded.firedThrough, createdAt), at, MAX_FIRES);
    if (truncated) this.#log.warn({ job: s.name, key: s.key, keptFrom: new Date(times[0]).toISOString() }, "schedule.dropped");
    const priority = s.options?.priority;
    let fired = 0;
    for (const t of times) {
      const id = fireId(s.name, s.key, t);
      const sent = await boss.send(s.name, s.data ?? null, { id, ...(priority !== undefined && { priority }) });
      if (sent) fired++;
    }
    await state.advanceFired(s.name, s.key, at);
    if (fired) this.#wake();
    return { fired, loaded };
  }

  /**
   * Logs `job.missed` for each fire time whose run had not started within the schedule's grace
   * period. Of passes racing over the same fire times, only the one that claims them checks.
   * @param {Awaited<ReturnType<Boss["getSchedules"]>>[number]} s
   * @param {import("./state.js").ScheduleProgress} loaded
   * @param {number} at
   */
  async #checkMissed(s, loaded, at) {
    const boss = /** @type {Boss} */ (this.#boss);
    const state = /** @type {import("./state.js").ScheduleState} */ (this.#state);
    const graceMinutes = Number(s.options?.grace) || DEFAULT_GRACE_MINUTES;
    const graceMs = graceMinutes * this.#timings.minuteMs;
    const until = at - graceMs;
    if (until <= loaded.checkedThrough) return 0;
    const createdAt = new Date(s.createdOn).getTime();
    const writtenAt = new Date(s.updatedOn ?? s.createdOn).getTime();
    const { times } = fireTimes(s.cron, s.timezone, Math.max(loaded.checkedThrough, createdAt), until, MAX_CHECKED);
    // Every lookup before the claim: a failed one leaves the range unclaimed for the next pass.
    const found = await Promise.all(times.map((t) => boss.findJobs(s.name, { id: fireId(s.name, s.key, t) })));
    if (!(await state.claimChecked(s.name, s.key, loaded.checkedThrough, until))) return 0;
    let missed = 0;
    for (const [i, t] of times.entries()) {
      const id = fireId(s.name, s.key, t);
      if (!isMissed(found[i][0], t, graceMs, writtenAt)) continue;
      missed++;
      this.#log.warn({ job: s.name, key: s.key, id, fireAt: new Date(t).toISOString(), graceMinutes }, "job.missed");
    }
    return missed;
  }

  /**
   * Starts due jobs into the free slots, from each queue whose `expireIn` fits in what is left of
   * the budget, so every job a tick starts has ended before the tick must answer. A job fetched
   * once draining has begun is not started: it stays active, and pg-boss retries it after its
   * `expireIn`, as it would one cut off by the shutdown.
   * @param {{ budgetEnd: number, counts: Record<string, number>, running: Set<string> }} tick
   * @returns {Promise<number>} jobs started
   */
  async #fill(tick) {
    const boss = /** @type {Boss} */ (this.#boss);
    const names = [...this.#queues.keys()];
    let fetched = 0;
    const offset = names.length ? this.#rotation++ % names.length : 0;
    for (let i = 0; i < names.length; i++) {
      const free = this.#concurrency - this.#running.size - this.#reserved;
      if (free <= 0 || this.#draining) break;
      const q = /** @type {NonNullable<ReturnType<typeof this.#queues.get>>} */ (this.#queues.get(names[(offset + i) % names.length]));
      if (q.expireIn * this.#timings.minuteMs > tick.budgetEnd - this.#clock.now()) continue;
      const fetchedAt = this.#clock.now();
      this.#reserved += free;
      let batch;
      try {
        batch = await boss.fetch(q.name, { batchSize: free });
      } finally {
        this.#reserved -= free;
      }
      if (this.#draining) {
        if (batch.length) this.#log.warn({ job: q.name, ids: batch.map((j) => j.id) }, "job.not_started");
        break;
      }
      for (const job of batch) {
        this.#run(q, job, fetchedAt, tick);
        fetched++;
      }
    }
    return fetched;
  }

  /**
   * @param {{ name: string, handler: Handler, expireIn: number }} q
   * @param {{ id: string, data: any, retryCount: number, expireInSeconds: number }} job
   * @param {number} fetchedAt
   * @param {{ counts: Record<string, number>, running: Set<string> }} tick
   */
  #run(q, job, fetchedAt, tick) {
    const boss = /** @type {Boss} */ (this.#boss);
    const clock = this.#clock;
    const key = `${q.name}/${job.id}/${job.retryCount}`;
    const fields = { job: q.name, id: job.id, attempt: job.retryCount };
    const attempt = { id: job.id, retryCount: job.retryCount };
    const abort = new AbortController();
    const expireMs = (job.expireInSeconds || Math.round((q.expireIn * this.#timings.minuteMs) / 1000)) * 1000;
    const signalIn = Math.max(0, fetchedAt + expireMs - this.#timings.signalLeadMs - clock.now());
    const timer = clock.setTimeout(() => abort.abort(new JobAbort("expireIn")), signalIn);
    const signalAt = this.#wallNow() + signalIn;
    this.#watchdog.arm(key, { ...fields, signalAt, deadline: signalAt + this.#timings.watchdogMs });
    this.#log.info(fields, "job.started");
    tick.counts.started++;
    const startedAt = clock.now();
    const info = Object.freeze({ id: job.id, name: q.name, retryCount: job.retryCount });

    const promise = (async () => {
      /** @type {unknown} */
      let error = null;
      let threw = false;
      try {
        await q.handler(job.data, { signal: abort.signal, job: info });
      } catch (err) {
        error = err;
        threw = true;
      }
      clock.clearTimeout(timer);
      // The handler is done: a slow settle below must not let the watchdog end the process.
      this.#watchdog.disarm(key);
      const durationMs = clock.now() - startedAt;
      if (threw) {
        this.#log.error({ ...fields, durationMs, err: error }, "job.failed");
        tick.counts.failed++;
      }
      try {
        const settled = threw
          ? await boss.fail(q.name, attempt, { message: error instanceof Error ? error.message : String(error) })
          : await boss.complete(q.name, attempt);
        if (settled.affected === 0) this.#log.warn({ ...fields, durationMs }, "job.discarded");
        else if (!threw) {
          this.#log.info({ ...fields, durationMs }, "job.completed");
          tick.counts.completed++;
        }
      } catch (err) {
        this.#log.error({ ...fields, err }, "job.settle_failed");
      }
    })().finally(() => {
      this.#running.delete(key);
      tick.running.delete(key);
      this.#wake();
    });
    this.#running.set(key, { promise, abort });
    tick.running.add(key);
  }

  /** @param {number} until epoch ms, or Infinity to wait for a wake */
  #waitForChange(until) {
    return new Promise((resolve) => {
      /** @type {unknown} */
      let timer = null;
      const done = () => {
        if (timer !== null) this.#clock.clearTimeout(timer);
        this.#wakers.delete(done);
        resolve(undefined);
      };
      this.#wakers.add(done);
      if (until !== Infinity) timer = this.#clock.setTimeout(done, Math.max(0, until - this.#clock.now()));
    });
  }

  #wake() {
    for (const wake of [...this.#wakers]) wake();
  }

  /**
   * @param {Promise<unknown>} promise
   * @param {number} ms
   * @returns {Promise<boolean>} whether it settled in time
   */
  #within(promise, ms) {
    return new Promise((resolve) => {
      const timer = this.#clock.setTimeout(() => resolve(false), ms);
      promise.then(
        () => {
          this.#clock.clearTimeout(timer);
          resolve(true);
        },
        () => {
          this.#clock.clearTimeout(timer);
          resolve(true);
        },
      );
    });
  }

  /**
   * On SIGTERM: no job starts after this, running handlers' signals fire, and they get up to
   * `drainMs` to finish. One still running is retried after its `expireIn`.
   */
  drain() {
    this.#draining ??= this.#drain();
    return this.#draining;
  }

  async #drain() {
    if (!this.#started) return;
    this.#wake();
    for (const r of this.#running.values()) r.abort.abort(new JobAbort("shutdown"));
    if (this.#running.size) {
      const all = Promise.allSettled([...this.#running.values()].map((r) => r.promise));
      if (!(await this.#within(all, this.#timings.drainMs))) {
        this.#log.warn({ running: [...this.#running.keys()] }, "job.drain_timeout");
      }
    }
    // pg-boss's own timers hold no job; bounded so a slow stop cannot outlast Cloud Run's SIGKILL.
    await this.#within(/** @type {Boss} */ (this.#boss).stop({ graceful: false, close: false, timeout: 1000 }), 1000);
  }
}
