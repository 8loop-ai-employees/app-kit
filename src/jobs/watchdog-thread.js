// The watchdog's thread. Its lines go to fd 1 with writeSync: a worker's console and process.stdout
// are relayed through the main thread's event loop, which the handler it is stopping may be
// blocking.
import { writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

/**
 * @typedef {{ job: string, id: string, attempt: number, signalAt: number, deadline: number }} Entry
 */

const { killDelayMs, blockedMs, checkEveryMs, messageKey, beats } =
  /** @type {{ killDelayMs: number, blockedMs: number, checkEveryMs: number, messageKey: string, beats: Int32Array }} */ (workerData);

/** The most silence one check can add. */
const maxElapsedMs = 4 * checkEveryMs;

/** @type {Map<string, Entry>} */
const armed = new Map();
let stopping = false;
let lastBeat = Atomics.load(beats, 0);
let checkedAt = performance.now();
let silentMs = 0;

parentPort?.on("message", (m) => {
  if (m.type === "arm") armed.set(m.key, m);
  else if (m.type === "disarm") armed.delete(m.key);
});

/**
 * Best-effort: a stdout that fails must not keep the signals below from being sent.
 * @param {string} severity
 * @param {string} message
 * @param {Record<string, unknown>} fields
 */
function line(severity, message, fields) {
  try {
    writeSync(1, `${JSON.stringify({ severity, time: new Date().toISOString(), [messageKey]: message, ...fields })}\n`);
  } catch {
    // Nowhere left to report it.
  }
}

/** @param {Entry} entry */
const fieldsOf = ({ job, id, attempt }) => ({ job, id, attempt });

/** @param {Entry} entry */
const signalOf = ({ signalAt }) => ({ signalAt: new Date(signalAt).toISOString() });

/** @param {Record<string, unknown>} fields */
function stop(fields) {
  stopping = true;
  line("ERROR", "watchdog.sigterm", fields);
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => {
    line("ERROR", "watchdog.sigkill", fields);
    process.kill(process.pid, "SIGKILL");
  }, killDelayMs);
}

/** How long the event loop has gone without a beat while a job runs. */
function measureSilence() {
  const at = performance.now();
  // Capped: a process that was itself paused, with its CPU taken away, is not a blocked loop.
  const elapsed = Math.min(at - checkedAt, maxElapsedMs);
  checkedAt = at;
  const beat = Atomics.load(beats, 0);
  silentMs = beat === lastBeat && armed.size > 0 ? silentMs + elapsed : 0;
  lastBeat = beat;
}

function check() {
  if (stopping) return;
  measureSilence();
  const now = Date.now();
  const late = [...armed.values()].find((entry) => now >= entry.deadline);
  if (!late && silentMs < blockedMs) return;
  // A job may be late only because another holds the loop, so a deadline that passes while the loop is
  // silent, for longer than one paused check can add, reports every running job: the thread cannot
  // tell which of them holds it, and stopping the process ends them all.
  const blocked = silentMs > maxElapsedMs ? { blockedMs: Math.round(silentMs) } : null;
  for (const entry of armed.values()) {
    const overran = now >= entry.deadline;
    if (!overran && !blocked) continue;
    line("ERROR", "job.failed", {
      ...fieldsOf(entry),
      ...(overran && signalOf(entry)),
      ...blocked,
      reason: overran
        ? "the handler was still running after its signal; stopping the process"
        : "the event loop was blocked while this job ran, by this job, another job or a request handler; stopping the process",
    });
  }
  stop({ ...(late && { ...fieldsOf(late), ...signalOf(late) }), ...blocked });
}

setInterval(check, checkEveryMs);
