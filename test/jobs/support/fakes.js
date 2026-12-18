import { randomUUID } from "node:crypto";
import { createLogger } from "../../../src/log.js";

/** Lets every promise chain that waits on no timer or I/O settle. */
export async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A clock whose time moves only when a test advances it. */
export class FakeClock {
  #now;
  /** @type {Array<{ at: number, seq: number, fn: () => void }>} */
  #timers = [];
  #seq = 0;

  constructor(start = Date.parse("2026-03-02T10:00:00.000Z")) {
    this.#now = start;
  }

  now() {
    return this.#now;
  }

  /** @param {() => void} fn @param {number} ms */
  setTimeout(fn, ms) {
    const timer = { at: this.#now + Math.max(0, ms), seq: ++this.#seq, fn };
    this.#timers.push(timer);
    return timer;
  }

  /** @param {unknown} timer */
  clearTimeout(timer) {
    this.#timers = this.#timers.filter((t) => t !== timer);
  }

  /** Moves time forward by `ms`, firing each timer due on the way in order. */
  async advance(ms) {
    const end = this.#now + ms;
    await flush();
    for (;;) {
      const due = this.#timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.#timers = this.#timers.filter((t) => t !== due);
      this.#now = due.at;
      due.fn();
      await flush();
    }
    this.#now = end;
    await flush();
  }

  /** A promise that resolves `ms` from now on this clock. */
  sleep(ms) {
    return new Promise((resolve) => this.setTimeout(() => resolve(undefined), ms));
  }
}

/** The parts of pg-boss the runtime uses, in memory, with pg-boss's attempt semantics. */
export class FakeBoss {
  /** @param {FakeClock} clock */
  constructor(clock) {
    this.clock = clock;
    /** @type {Map<string, any>} */
    this.queues = new Map();
    /** @type {Map<string, any>} */
    this.jobs = new Map();
    /** @type {Map<string, any>} */
    this.schedules = new Map();
    /** @type {Array<{ op: string, name?: string, at: number, attempt?: any }>} */
    this.calls = [];
  }

  async getQueue(name) {
    return this.queues.get(name) ?? null;
  }

  async createQueue(name, options) {
    this.queues.set(name, { name, ...options });
  }

  async updateQueue(name, options) {
    Object.assign(this.queues.get(name), options);
  }

  async send(name, data, options = {}) {
    const q = this.queues.get(name);
    if (!q) throw new Error(`Queue ${name} not found`);
    const id = options.id ?? randomUUID();
    if (this.jobs.has(id)) return null;
    this.jobs.set(id, {
      id,
      name,
      data,
      state: "created",
      retryCount: 0,
      startedOn: null,
      everStarted: false,
      expireInSeconds: q.expireInSeconds,
      retryLimit: q.retryLimit,
      retryDelay: q.retryDelay ?? 0,
      startAfter: this.clock.now(),
      sentAt: this.clock.now(),
    });
    return id;
  }

  async fetch(name, { batchSize }) {
    this.calls.push({ op: "fetch", name, at: this.clock.now() });
    const due = [...this.jobs.values()]
      .filter((j) => j.name === name && (j.state === "created" || j.state === "retry") && j.startAfter <= this.clock.now())
      .slice(0, batchSize);
    for (const j of due) {
      if (j.everStarted) j.retryCount++;
      j.everStarted = true;
      j.state = "active";
      j.startedOn = new Date(this.clock.now());
    }
    return due.map((j) => ({ id: j.id, name: j.name, data: j.data, retryCount: j.retryCount, expireInSeconds: j.expireInSeconds }));
  }

  #attempt(attempt) {
    const j = this.jobs.get(attempt.id);
    return j && j.state === "active" && j.retryCount === attempt.retryCount ? j : null;
  }

  #retryOrFail(j) {
    if (j.retryCount >= j.retryLimit) {
      j.state = "failed";
      return;
    }
    j.state = "retry";
    j.startAfter = this.clock.now() + j.retryDelay * 1000;
  }

  async complete(name, attempt) {
    this.calls.push({ op: "complete", name, attempt, at: this.clock.now() });
    const j = this.#attempt(attempt);
    if (!j) return { affected: 0 };
    j.state = "completed";
    return { affected: 1 };
  }

  async fail(name, attempt, data) {
    this.calls.push({ op: "fail", name, attempt, at: this.clock.now() });
    const j = this.#attempt(attempt);
    if (!j) return { affected: 0 };
    this.#retryOrFail(j);
    j.output = data;
    return { affected: 1 };
  }

  async supervise() {
    this.calls.push({ op: "supervise", at: this.clock.now() });
    for (const j of this.jobs.values()) {
      if (j.state === "active" && j.startedOn.getTime() + j.expireInSeconds * 1000 <= this.clock.now()) this.#retryOrFail(j);
    }
  }

  async getSchedules() {
    return [...this.schedules.values()].map((s) => ({ ...s }));
  }

  async schedule(name, cron, data, options) {
    if (!this.queues.has(name)) throw new Error(`Queue ${name} not found`);
    const key = options?.key ?? "";
    const id = `${name}\u0000${key}`;
    const now = new Date(this.clock.now());
    const existing = this.schedules.get(id);
    this.schedules.set(id, {
      name,
      key,
      cron,
      timezone: options?.tz ?? "UTC",
      data,
      options,
      createdOn: existing?.createdOn ?? now,
      updatedOn: now,
    });
  }

  async unschedule(name, key = "") {
    this.schedules.delete(`${name}\u0000${key}`);
  }

  async findJobs(name, { id }) {
    const j = this.jobs.get(id);
    return j && j.name === name ? [{ ...j }] : [];
  }

  async stop() {
    this.calls.push({ op: "stop", at: this.clock.now() });
  }

  /** @param {string} name */
  jobsOf(name) {
    return [...this.jobs.values()].filter((j) => j.name === name);
  }
}

/** `kit_schedules`, in memory. */
export class FakeState {
  /** @type {Map<string, { firedThrough: number, checkedThrough: number }>} */
  rows = new Map();

  async load(name, key, since) {
    const id = `${name}\u0000${key}`;
    if (!this.rows.has(id)) this.rows.set(id, { firedThrough: since, checkedThrough: since });
    return { .../** @type {any} */ (this.rows.get(id)) };
  }

  async advanceFired(name, key, to) {
    const row = /** @type {any} */ (this.rows.get(`${name}\u0000${key}`));
    row.firedThrough = Math.max(row.firedThrough, to);
  }

  async claimChecked(name, key, from, to) {
    const row = /** @type {any} */ (this.rows.get(`${name}\u0000${key}`));
    if (row.checkedThrough !== from) return false;
    row.checkedThrough = to;
    return true;
  }
}

/** A watchdog that records what it is told. */
export function fakeWatchdog() {
  /** @type {Map<string, any>} */
  const armed = new Map();
  /** @type {Array<{ op: string, key: string, entry?: any }>} */
  const events = [];
  return {
    armed,
    events,
    arm(key, entry) {
      armed.set(key, entry);
      events.push({ op: "arm", key, entry });
    },
    disarm(key) {
      armed.delete(key);
      events.push({ op: "disarm", key });
    },
    async stop() {},
  };
}

/** The kit's logger, writing into an array. */
export function captureLogger() {
  /** @type {any[]} */
  const lines = [];
  const logger = createLogger({ write: (s) => void lines.push(JSON.parse(s)) });
  return { logger, lines };
}

/** @param {any} line */
export function messageOf(line) {
  return line.msg;
}

/** @param {any[]} lines @param {string} message */
export function linesOf(lines, message) {
  return lines.filter((l) => messageOf(l) === message);
}
