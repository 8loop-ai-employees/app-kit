import { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { TIMINGS } from "./timings.js";

/**
 * pg-boss on the app's own pool, so the app and its jobs hold at most the pool's connections. It
 * fires no cron of its own (`schedule: false`) and runs no workers: the tick does both. Its
 * supervision timers stay on, but nothing relies on them.
 * @param {import("pg").Pool} pool
 * @param {import("./timings.js").Timings} [timings]
 * @returns {PgBoss}
 */
export function createBoss(pool, timings = TIMINGS) {
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
    schedule: false,
    monitorIntervalSeconds: timings.superviseMonitorSeconds,
  });
  boss.on("error", (err) => log.error({ err }, "jobs.error"));
  boss.on("warning", (warning) => log.warn({ warning: warning?.message }, "jobs.warning"));
  return boss;
}
