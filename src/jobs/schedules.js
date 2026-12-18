import { createHash } from "node:crypto";
import { CronExpressionParser } from "cron-parser";

/** The UUID namespace a fire's job id is derived in (RFC 9562 version 5). */
const NAMESPACE = Buffer.from("8b0c3f6e2d5a4e1f9c7b0a3d6e9f2c41", "hex");

/**
 * The job id of one fire of a schedule. Every instance, and a tick delivered twice, derive the same
 * id, and pg-boss inserts a job with an id it already holds only once.
 * @param {string} name
 * @param {string} key
 * @param {number} at fire time, epoch ms
 * @returns {string}
 */
export function fireId(name, key, at) {
  const h = createHash("sha1")
    .update(NAMESPACE)
    .update(`${name}\u0000${key}\u0000${new Date(at).toISOString()}`)
    .digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * Throws unless `cron` is a cron expression that fires at most once a minute: a pass runs each
 * minute, so a seconds field could not be honoured.
 * @param {string} cron
 * @param {string} [tz]
 */
export function checkCron(cron, tz = "UTC") {
  if (typeof cron !== "string" || !cron.trim()) throw new TypeError("jobs.schedule: cron must be a cron expression");
  if (!isTimeZone(tz)) throw new RangeError(`jobs.schedule: "${tz}" is not an IANA time zone`);
  const parsed = CronExpressionParser.parse(cron, { tz, hashSeed: cron });
  const seconds = parsed.fields.second.values;
  if (seconds.length !== 1 || seconds[0] !== 0) {
    throw new RangeError(`jobs.schedule: "${cron}" has a seconds field; schedules fire at most once a minute`);
  }
}

/** @param {string} tz */
function isTimeZone(tz) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The fire times of `cron` in `(from, to]`, oldest first, at most the latest `max` of them. It walks
 * back from `to`, so a long outage costs no more than `max + 1` steps.
 * @param {string} cron
 * @param {string} tz
 * @param {number} from epoch ms, exclusive
 * @param {number} to epoch ms, inclusive
 * @param {number} max
 * @returns {{ times: number[], truncated: boolean }} truncated: older fire times in the window were left out
 */
export function fireTimes(cron, tz, from, to, max) {
  /** @type {number[]} */
  const times = [];
  if (to <= from) return { times, truncated: false };
  // prev() is strictly before its start, and `to` itself is in the window. An H field is drawn from
  // the seed, so a fixed one keeps every pass and the missed-run check on the same minute.
  const it = CronExpressionParser.parse(cron, { tz: tz || "UTC", currentDate: new Date(to + 1), hashSeed: cron });
  while (it.hasPrev()) {
    const at = it.prev().getTime();
    if (at <= from) break;
    if (times.length === max) return { times: times.reverse(), truncated: true };
    times.push(at);
  }
  return { times: times.reverse(), truncated: false };
}

/**
 * Whether the run of a fire at `fireAt` was missed: it had not started `graceMs` after its fire
 * time. A run that started and is still going was not.
 * @param {{ state: string, retryCount: number, startedOn: Date | null } | undefined} job the fire's job, if any
 * @param {number} fireAt
 * @param {number} graceMs
 * @param {number} writtenAt when the schedule was last written: a fire before it may have been due
 *                           under an earlier expression, so only a job that exists can show it missed
 */
export function isMissed(job, fireAt, graceMs, writtenAt) {
  if (!job) return fireAt > writtenAt;
  if (job.state === "cancelled") return false;
  if (job.retryCount > 0) return false;
  if (!job.startedOn) return true;
  return new Date(job.startedOn).getTime() > fireAt + graceMs;
}
